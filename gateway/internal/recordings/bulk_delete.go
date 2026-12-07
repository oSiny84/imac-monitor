package recordings

import (
	"context"
	"errors"
	"io/fs"
	"time"
)

// BulkDeleteResult counts what happened to each recording a bulk delete named.
type BulkDeleteResult struct {
	Deleted   int `json:"deleted"`
	Protected int `json:"protected"` // Kept: unprotecting first is the owner's second look.
	Skipped   int `json:"skipped"`   // Spool segments and names that are not recordings.
	Missing   int `json:"missing"`   // Already gone, for example removed by retention.
	Failed    int `json:"failed"`    // Protection state unknown or the file could not be removed.
}

// DeleteMany deletes each named recording with the same checks as Delete. It keeps going
// after a refusal so one protected recording does not stop the rest.
func (s *Store) DeleteMany(ctx context.Context, ids []string) (BulkDeleteResult, error) {
	var result BulkDeleteResult
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		if err := ctx.Err(); err != nil {
			return result, err
		}
		err := s.Delete(ctx, id)
		switch {
		case err == nil:
			result.Deleted++
		case errors.Is(err, ErrProtected):
			result.Protected++
		case errors.Is(err, ErrProtectionUnsupported):
			result.Skipped++
		case errors.Is(err, fs.ErrNotExist):
			result.Missing++
		case ctx.Err() != nil:
			return result, ctx.Err()
		default:
			result.Failed++
		}
	}
	return result, nil
}

// IDsStartedIn lists the recordings whose start time is in [from, to), newest first. A zero
// bound is unbounded, as in Search.
func (s *Store) IDsStartedIn(from, to time.Time) ([]string, error) {
	items, err := s.List()
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if !from.IsZero() && item.StartedAt.Before(from) {
			continue
		}
		if !to.IsZero() && !item.StartedAt.Before(to) {
			continue
		}
		ids = append(ids, item.ID)
	}
	return ids, nil
}
