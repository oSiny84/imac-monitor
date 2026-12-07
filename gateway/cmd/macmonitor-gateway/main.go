package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"macmonitor.local/gateway/internal/auth"
	"macmonitor.local/gateway/internal/chat"
	"macmonitor.local/gateway/internal/config"
	"macmonitor.local/gateway/internal/diag"
	"macmonitor.local/gateway/internal/publicip"
	"macmonitor.local/gateway/internal/recordings"
	webserver "macmonitor.local/gateway/internal/server"
	"macmonitor.local/gateway/internal/speaker"
)

var passwordInput = bufio.NewReader(io.LimitReader(os.Stdin, 4098))

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	switch os.Args[1] {
	case "serve":
		serve(os.Args[2:])
	case "hash-password":
		hashPassword(os.Args[2:])
	case "init":
		initialize(os.Args[2:])
	case "check-config":
		checkConfig(os.Args[2:])
	default:
		usage()
	}
}

func serve(arguments []string) {
	flags := flag.NewFlagSet("serve", flag.ExitOnError)
	configPath := flags.String("config", "", "path to gateway JSON configuration")
	_ = flags.Parse(arguments)
	if *configPath == "" {
		log.Fatal("-config is required")
	}

	cfg, err := config.Load(*configPath)
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}
	server, err := webserver.New(cfg)
	if err != nil {
		log.Fatalf("server initialization error: %v", err)
	}
	// One player for the web page and the bot, so two sounds never play over each other.
	player := speaker.New(recordings.LocateFFmpeg(), log.Printf)
	server.SetTalker(player)
	server.SetDiagnostics(diag.New(diag.DefaultDir()))

	httpServer := &http.Server{
		Addr:              cfg.ListenAddress,
		Handler:           server.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      0,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 20,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			NextProtos: []string{"h2", "http/1.1"},
		},
	}

	// The bot is optional and follows telegram.json on its own, so a missing or broken file
	// never stops the web server. The process ends with the app, which also ends the bot.
	publicAddress := publicip.New()
	go chat.Supervise(context.Background(), cfg.TelegramFile, 10*time.Second, func(telegram chat.Config) *chat.Bot {
		bot := chat.New(telegram, chat.DescribeOrigins(cfg.AllowedOrigins()), cfg.LiveDemandFile, cfg.MonitoringStatusFile,
			filepath.Join(filepath.Dir(cfg.LiveDemandFile), "telegram-state.json"))
		bot.ViewerSeen = server.LastViewerDemand
		bot.Diagnose = diag.New(diag.DefaultDir()).Report
		bot.SleepMac = sleepMac
		bot.WakeMac = wakeMac
		bot.DisplayOff = displayOff
		bot.RecordingFile = cfg.RecordingDemandFile
		bot.Speak = player.Say
		bot.PublicIP = publicAddress.Lookup
		bot.ExternalHosts = chat.ExternalHosts(cfg.AllowedOrigins())
		return bot
	}, log.Printf)

	log.Printf("MacMonitor gateway listening on %s", cfg.ListenAddress)
	if err := httpServer.ListenAndServeTLS(cfg.TLSCertificateFile, cfg.TLSPrivateKeyFile); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

func hashPassword(arguments []string) {
	flags := flag.NewFlagSet("hash-password", flag.ExitOnError)
	_ = flags.Parse(arguments)
	password := readPassword("Password")
	hash, err := auth.HashPassword(password)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(hash)
}

func initialize(arguments []string) {
	flags := flag.NewFlagSet("init", flag.ExitOnError)
	output := flags.String("output", "", "absolute output path")
	origin := flags.String("origin", "", "public HTTPS origin, for example https://camera.example:8443")
	listen := flags.String("listen", ":8443", "HTTPS listen address")
	certificate := flags.String("cert", "", "absolute TLS certificate path")
	privateKey := flags.String("key", "", "absolute TLS private key path")
	recordings := flags.String("recordings", "", "absolute recordings directory")
	var alsoOrigins []string
	flags.Func("also-origin", "another HTTPS origin of this gateway, for example the external address; repeatable",
		func(value string) error {
			alsoOrigins = append(alsoOrigins, value)
			return nil
		})
	_ = flags.Parse(arguments)
	if *output == "" || *origin == "" || *certificate == "" || *privateKey == "" || *recordings == "" {
		flags.Usage()
		os.Exit(2)
	}

	password := readPassword("New password")
	confirmation := readPassword("Confirm password")
	if password != confirmation {
		log.Fatal("passwords do not match")
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		log.Fatal(err)
	}
	cfg := config.Config{
		ListenAddress:       *listen,
		TLSCertificateFile:  *certificate,
		TLSPrivateKeyFile:   *privateKey,
		PublicOrigin:        *origin,
		AdditionalOrigins:   alsoOrigins,
		MediaMTXURL:         "http://127.0.0.1:8889",
		RecordingsDirectory: *recordings,
		PasswordHash:        hash,
		SessionIdleMinutes:  30,
		SessionMaxHours:     24,
	}
	if err := config.Save(*output, cfg); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("Wrote %s\n", *output)
}

func checkConfig(arguments []string) {
	flags := flag.NewFlagSet("check-config", flag.ExitOnError)
	configPath := flags.String("config", "", "path to gateway JSON configuration")
	_ = flags.Parse(arguments)
	if *configPath == "" {
		flags.Usage()
		os.Exit(2)
	}

	cfg, err := config.Load(*configPath)
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}
	pair, err := tls.LoadX509KeyPair(cfg.TLSCertificateFile, cfg.TLSPrivateKeyFile)
	if err != nil {
		log.Fatalf("TLS certificate/key error: %v", err)
	}
	if len(pair.Certificate) == 0 {
		log.Fatal("TLS certificate/key error: certificate chain is empty")
	}
	certificate, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		log.Fatalf("TLS certificate error: %v", err)
	}
	now := time.Now()
	if now.Before(certificate.NotBefore) {
		log.Fatalf("TLS certificate is not valid before %s", certificate.NotBefore.Format(time.RFC3339))
	}
	if !now.Before(certificate.NotAfter) {
		log.Fatalf("TLS certificate expired at %s", certificate.NotAfter.Format(time.RFC3339))
	}
	origin, err := url.Parse(cfg.PublicOrigin)
	if err != nil {
		log.Fatalf("public origin error: %v", err)
	}
	if err := certificate.VerifyHostname(origin.Hostname()); err != nil {
		log.Fatalf("TLS certificate does not match %s: %v", origin.Hostname(), err)
	}
	// An extra address the certificate does not name still works after the browser warning,
	// as with a domain certificate and the home Wi-Fi address, so it is reported, not refused.
	uncovered := uncoveredOrigins(certificate, cfg.AdditionalOrigins)
	privateKeyInfo, err := os.Stat(cfg.TLSPrivateKeyFile)
	if err != nil {
		log.Fatalf("private key error: %v", err)
	}
	if privateKeyInfo.Mode().Perm()&0o077 != 0 {
		log.Fatalf("private key permissions must deny group/other access; found %04o", privateKeyInfo.Mode().Perm())
	}
	recordingsInfo, err := os.Stat(cfg.RecordingsDirectory)
	if err != nil {
		log.Fatalf("recordings directory error: %v", err)
	}
	if !recordingsInfo.IsDir() {
		log.Fatal("recordingsDirectory is not a directory")
	}
	telegramSummary := "telegram: not configured"
	telegram, err := chat.LoadConfig(cfg.TelegramFile)
	switch {
	case err == nil:
		telegramInfo, statErr := os.Stat(cfg.TelegramFile)
		if statErr != nil {
			log.Fatalf("telegram configuration error: %v", statErr)
		}
		if telegramInfo.Mode().Perm()&0o077 != 0 {
			log.Fatalf("telegram configuration must deny group/other access; found %04o", telegramInfo.Mode().Perm())
		}
		telegramSummary = fmt.Sprintf("telegram: chat %d, camera stays on %d minutes per request", telegram.ChatID, telegram.ViewMinutes)
	case errors.Is(err, fs.ErrNotExist):
	default:
		log.Fatalf("telegram configuration error: %v", err)
	}

	fmt.Printf("gateway configuration: OK\n")
	fmt.Printf("public origin: %s\n", cfg.PublicOrigin)
	for _, extra := range cfg.AdditionalOrigins {
		fmt.Printf("also allowed origin: %s\n", extra)
	}
	for _, extra := range uncovered {
		fmt.Printf("warning: the TLS certificate does not name %s; browsers will warn there\n", extra)
	}
	fmt.Printf("listen address: %s\n", cfg.ListenAddress)
	fmt.Printf("certificate expires: %s\n", certificate.NotAfter.Format(time.RFC3339))
	fmt.Printf("recordings directory: %s\n", cfg.RecordingsDirectory)
	fmt.Printf("%s\n", telegramSummary)
}

// uncoveredOrigins lists the origins whose host the certificate does not name.
func uncoveredOrigins(certificate *x509.Certificate, origins []string) []string {
	var uncovered []string
	for _, raw := range origins {
		parsed, err := url.Parse(raw)
		if err != nil || certificate.VerifyHostname(parsed.Hostname()) != nil {
			uncovered = append(uncovered, raw)
		}
	}
	return uncovered
}

func readPassword(prompt string) string {
	hidden := setTerminalEcho(false) == nil
	if hidden {
		defer func() {
			_ = setTerminalEcho(true)
			fmt.Fprintln(os.Stderr)
		}()
		fmt.Fprintf(os.Stderr, "%s: ", prompt)
	} else {
		fmt.Fprintf(os.Stderr, "%s (input is visible): ", prompt)
	}
	password, err := passwordInput.ReadString('\n')
	if err != nil && len(password) == 0 {
		log.Fatal(err)
	}
	return strings.TrimRight(password, "\r\n")
}

func setTerminalEcho(enabled bool) error {
	argument := "-echo"
	if enabled {
		argument = "echo"
	}
	command := exec.Command("stty", argument)
	command.Stdin = os.Stdin
	command.Stdout = os.Stderr
	command.Stderr = os.Stderr
	return command.Run()
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: macmonitor-gateway <serve|hash-password|init|check-config> [options]")
	os.Exit(2)
}

// sleepMac asks macOS to sleep now, the same request the Apple menu makes. It needs no root.
// wakeMac declares user activity, which turns a dark wake into a full wake as the app's
// FullWakeRequester does. It lights the display; the caller turns it off.
func wakeMac(ctx context.Context) error {
	output, err := exec.CommandContext(ctx, "/usr/bin/caffeinate", "-u", "-t", "2").CombinedOutput()
	if err != nil {
		return fmt.Errorf("caffeinate -u: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func displayOff(ctx context.Context) error {
	output, err := exec.CommandContext(ctx, "/usr/bin/pmset", "displaysleepnow").CombinedOutput()
	if err != nil {
		return fmt.Errorf("pmset displaysleepnow: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func sleepMac(ctx context.Context) error {
	output, err := exec.CommandContext(ctx, "/usr/bin/pmset", "sleepnow").CombinedOutput()
	if err != nil {
		return fmt.Errorf("pmset sleepnow: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}
