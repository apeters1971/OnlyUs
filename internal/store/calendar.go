package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

const MaxCalendarICSBytes = 8 << 20 // 8 MiB max for imported .ics text

type CalendarSubscription struct {
	ID         string    `json:"id"`
	UserID     string    `json:"userId"`
	Name       string    `json:"name"`
	URL        string    `json:"url,omitempty"`
	SourceType string    `json:"sourceType"` // "url" | "file"
	Color      string    `json:"color"`
	CreatedAt  time.Time `json:"createdAt"`
}

type CalendarSubscriptionData struct {
	CalendarSubscription
	ICSData string
}

type CreateCalendarInput struct {
	UserID  string
	Name    string
	URL     string
	ICSData string
	Color   string
}

func normalizeCalendarColor(c string) string {
	c = strings.TrimSpace(c)
	switch c {
	case "#10b981", "#3b82f6", "#8b5cf6", "#f59e0b", "#ef4444", "#ec4899", "#06b6d4":
		return c
	default:
		return "#10b981"
	}
}

func normalizeCalendarURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	low := strings.ToLower(raw)
	if strings.HasPrefix(low, "webcal://") {
		return "https://" + raw[len("webcal://"):]
	}
	if strings.HasPrefix(low, "webcals://") {
		return "https://" + raw[len("webcals://"):]
	}
	return raw
}

func (s *Store) CreateCalendar(in CreateCalendarInput) (CalendarSubscription, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return CalendarSubscription{}, fmt.Errorf("calendar name is required")
	}
	if len(name) > 80 {
		name = name[:80]
	}
	u := normalizeCalendarURL(in.URL)
	ics := strings.TrimSpace(in.ICSData)
	if u == "" && ics == "" {
		return CalendarSubscription{}, fmt.Errorf("either an iCal URL or an .ics file is required")
	}
	if u != "" {
		low := strings.ToLower(u)
		if !strings.HasPrefix(low, "https://") && !strings.HasPrefix(low, "http://") {
			return CalendarSubscription{}, fmt.Errorf("iCal URL must start with https://, http://, or webcal://")
		}
		if len(u) > 2000 {
			return CalendarSubscription{}, fmt.Errorf("iCal URL is too long")
		}
	}
	if len(ics) > MaxCalendarICSBytes {
		return CalendarSubscription{}, fmt.Errorf(".ics file exceeds 8 MiB limit")
	}
	color := normalizeCalendarColor(in.Color)
	id := "cal_" + newID()
	now := time.Now().UTC()

	_, err := s.db.Exec(
		`INSERT INTO calendar_subscriptions (id, user_id, name, url, ics_data, color, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, in.UserID, name, u, ics, color, now.Format(time.RFC3339Nano),
	)
	if err != nil {
		return CalendarSubscription{}, err
	}
	srcType := "url"
	if u == "" {
		srcType = "file"
	}
	return CalendarSubscription{
		ID:         id,
		UserID:     in.UserID,
		Name:       name,
		URL:        u,
		SourceType: srcType,
		Color:      color,
		CreatedAt:  now,
	}, nil
}

func (s *Store) ListCalendars(userID string) ([]CalendarSubscription, error) {
	rows, err := s.db.Query(
		`SELECT id, user_id, name, url, CASE WHEN url = '' THEN 'file' ELSE 'url' END, color, created_at
		 FROM calendar_subscriptions
		 WHERE user_id = ?
		 ORDER BY created_at ASC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CalendarSubscription, 0)
	for rows.Next() {
		var c CalendarSubscription
		var createdStr string
		if err := rows.Scan(&c.ID, &c.UserID, &c.Name, &c.URL, &c.SourceType, &c.Color, &createdStr); err != nil {
			return nil, err
		}
		c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) GetCalendarData(id, userID string) (CalendarSubscriptionData, error) {
	var c CalendarSubscriptionData
	var createdStr string
	err := s.db.QueryRow(
		`SELECT id, user_id, name, url, ics_data, color, created_at
		 FROM calendar_subscriptions
		 WHERE id = ? AND user_id = ?`,
		id, userID,
	).Scan(&c.ID, &c.UserID, &c.Name, &c.URL, &c.ICSData, &c.Color, &createdStr)
	if err == sql.ErrNoRows {
		return CalendarSubscriptionData{}, ErrNotFound
	}
	if err != nil {
		return CalendarSubscriptionData{}, err
	}
	c.SourceType = "url"
	if c.URL == "" {
		c.SourceType = "file"
	}
	c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	return c, nil
}

func (s *Store) DeleteCalendar(id, userID string) error {
	res, err := s.db.Exec(`DELETE FROM calendar_subscriptions WHERE id = ? AND user_id = ?`, id, userID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// AppendCalendarEvents appends one or more raw RFC 5545 VEVENT blocks into a connected calendar's local ICS data.
// Works for both local (.ics) calendars and subscribed URL calendars (local additions merge seamlessly on read).
func (s *Store) AppendCalendarEvents(id, userID, veventsBlock string) (CalendarSubscription, error) {
	cd, err := s.GetCalendarData(id, userID)
	if err != nil {
		return CalendarSubscription{}, err
	}
	block := strings.TrimSpace(veventsBlock)
	if block == "" {
		return cd.CalendarSubscription, nil
	}
	cur := strings.TrimSpace(cd.ICSData)
	var updated string
	if cur == "" {
		updated = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//OnlyUs//Poll Calendar//EN\r\n" + block + "\r\nEND:VCALENDAR\r\n"
	} else {
		upper := strings.ToUpper(cur)
		if endIdx := strings.LastIndex(upper, "END:VCALENDAR"); endIdx >= 0 {
			updated = strings.TrimRight(cur[:endIdx], "\r\n") + "\r\n" + block + "\r\n" + cur[endIdx:] + "\r\n"
		} else {
			updated = cur + "\r\n" + block + "\r\nEND:VCALENDAR\r\n"
		}
	}
	if len(updated) > MaxCalendarICSBytes {
		return CalendarSubscription{}, fmt.Errorf("calendar exceeds 8 MiB limit")
	}
	if _, err := s.db.Exec(
		`UPDATE calendar_subscriptions SET ics_data = ? WHERE id = ? AND user_id = ?`,
		updated, id, userID,
	); err != nil {
		return CalendarSubscription{}, err
	}
	return cd.CalendarSubscription, nil
}
