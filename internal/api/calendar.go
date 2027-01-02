package api

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/store"
)

type CalendarEvent struct {
	ID            string `json:"id"`
	CalendarID    string `json:"calendarId"`
	CalendarName  string `json:"calendarName"`
	CalendarColor string `json:"calendarColor"`
	Title         string `json:"title"`
	Description   string `json:"description,omitempty"`
	Location      string `json:"location,omitempty"`
	URL           string `json:"url,omitempty"`
	Start         string `json:"start"`   // RFC3339 or YYYY-MM-DD for all-day
	End           string `json:"end"`     // RFC3339 or YYYY-MM-DD (exclusive) for all-day
	DateKey       string `json:"dateKey"` // YYYY-MM-DD for calendar grid placement
	AllDay        bool   `json:"allDay"`
	Recurring     bool   `json:"recurring,omitempty"`
}

func (s *Server) handleListCalendars(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	list, err := s.Store.ListCalendars(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"calendars": list})
}

func (s *Server) handleCreateCalendar(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxCalendarICSBytes+64<<10)
	var in struct {
		Name    string `json:"name"`
		URL     string `json:"url"`
		ICSData string `json:"icsData"`
		Color   string `json:"color"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if strings.TrimSpace(in.ICSData) != "" && !strings.Contains(strings.ToUpper(in.ICSData), "BEGIN:VCALENDAR") {
		writeError(w, http.StatusBadRequest, "file does not look like a valid iCalendar (.ics) file")
		return
	}
	cal, err := s.Store.CreateCalendar(store.CreateCalendarInput{
		UserID:  u.ID,
		Name:    in.Name,
		URL:     in.URL,
		ICSData: in.ICSData,
		Color:   in.Color,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"calendar": cal})
}

func (s *Server) handleDeleteCalendar(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.Store.DeleteCalendar(r.PathValue("id"), u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func parseCalendarWindow(r *http.Request) (time.Time, time.Time) {
	now := time.Now().UTC()
	from := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -7)
	to := from.AddDate(0, 2, 14)

	if fs := strings.TrimSpace(r.URL.Query().Get("from")); fs != "" {
		if t, err := time.Parse("2006-01-02", fs); err == nil {
			from = t.UTC()
		}
	}
	if ts := strings.TrimSpace(r.URL.Query().Get("to")); ts != "" {
		if t, err := time.Parse("2006-01-02", ts); err == nil {
			to = t.UTC().Add(24 * time.Hour)
		}
	}
	// Cap window to 18 months to keep recurrence expansion fast and bounded.
	if to.Sub(from) > 550*24*time.Hour {
		to = from.Add(550 * 24 * time.Hour)
	}
	if !to.After(from) {
		to = from.AddDate(0, 1, 0)
	}
	return from, to
}

func (s *Server) handleListAllCalendarEvents(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	from, to := parseCalendarWindow(r)
	cals, err := s.Store.ListCalendars(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	events := make([]CalendarEvent, 0)
	warnings := make([]string, 0)
	for _, meta := range cals {
		cd, err := s.Store.GetCalendarData(meta.ID, u.ID)
		if err != nil {
			continue
		}
		ev, ferr := s.loadCalendarEvents(r.Context(), cd, from, to)
		if ferr != nil {
			warnings = append(warnings, fmt.Sprintf("%s: %s", cd.Name, ferr.Error()))
			continue
		}
		events = append(events, ev...)
	}
	sortCalendarEvents(events)
	writeJSON(w, http.StatusOK, map[string]any{"events": events, "warnings": warnings})
}

func (s *Server) handleListCalendarEvents(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	cd, err := s.Store.GetCalendarData(r.PathValue("id"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	from, to := parseCalendarWindow(r)
	events, err := s.loadCalendarEvents(r.Context(), cd, from, to)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Calendar sync failed: "+err.Error())
		return
	}
	sortCalendarEvents(events)
	writeJSON(w, http.StatusOK, map[string]any{"events": events, "calendar": cd.CalendarSubscription})
}

func sortCalendarEvents(events []CalendarEvent) {
	sort.Slice(events, func(i, j int) bool {
		if events[i].DateKey != events[j].DateKey {
			return events[i].DateKey < events[j].DateKey
		}
		if events[i].AllDay != events[j].AllDay {
			return events[i].AllDay
		}
		if events[i].Start != events[j].Start {
			return events[i].Start < events[j].Start
		}
		return events[i].Title < events[j].Title
	})
}

func (s *Server) loadCalendarEvents(ctx context.Context, cd store.CalendarSubscriptionData, from, to time.Time) ([]CalendarEvent, error) {
	var all []CalendarEvent
	var fetchErr error
	if cd.URL != "" {
		fetched, err := s.fetchICSFeed(ctx, cd.URL)
		if err != nil {
			fetchErr = err
		} else {
			all = append(all, parseICSEvents(fetched, cd.CalendarSubscription, from, to)...)
		}
	}
	if strings.TrimSpace(cd.ICSData) != "" {
		all = append(all, parseICSEvents(cd.ICSData, cd.CalendarSubscription, from, to)...)
	}
	if fetchErr != nil && len(all) == 0 {
		return nil, fetchErr
	}
	return all, nil
}

func escapeICSText(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = strings.ReplaceAll(s, "\n", `\n`)
	s = strings.ReplaceAll(s, ";", `\;`)
	s = strings.ReplaceAll(s, ",", `\,`)
	return s
}

func buildVEventBlock(uid, title, startStr, endStr string, allDay bool, description, location string) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return "", fmt.Errorf("event title is required")
	}
	startStr = strings.TrimSpace(startStr)
	endStr = strings.TrimSpace(endStr)
	if startStr == "" {
		return "", fmt.Errorf("event start date/time is required")
	}

	var dtStartLine, dtEndLine string
	if allDay || (len(startStr) == 10 && !strings.Contains(startStr, "T")) {
		st, err := time.Parse("2006-01-02", startStr[:min(10, len(startStr))])
		if err != nil {
			return "", fmt.Errorf("invalid all-day start date %q", startStr)
		}
		en := st.AddDate(0, 0, 1)
		if endStr != "" {
			if parsedEnd, perr := time.Parse("2006-01-02", endStr[:min(10, len(endStr))]); perr == nil {
				if parsedEnd.After(st) {
					en = parsedEnd
				}
			}
		}
		dtStartLine = "DTSTART;VALUE=DATE:" + st.Format("20060102")
		dtEndLine = "DTEND;VALUE=DATE:" + en.Format("20060102")
	} else {
		parseDT := func(raw string) (time.Time, error) {
			for _, layout := range []string{
				time.RFC3339,
				time.RFC3339Nano,
				"2006-01-02T15:04:05",
				"2006-01-02T15:04",
			} {
				if t, err := time.Parse(layout, raw); err == nil {
					return t.UTC(), nil
				}
			}
			return time.Time{}, fmt.Errorf("invalid timestamp %q", raw)
		}
		st, err := parseDT(startStr)
		if err != nil {
			return "", err
		}
		en := st.Add(time.Hour)
		if endStr != "" {
			if parsedEnd, perr := parseDT(endStr); perr == nil && parsedEnd.After(st) {
				en = parsedEnd
			}
		}
		dtStartLine = "DTSTART:" + st.Format("20060102T150405Z")
		dtEndLine = "DTEND:" + en.Format("20060102T150405Z")
	}

	var b strings.Builder
	b.WriteString("BEGIN:VEVENT\r\n")
	b.WriteString("UID:" + uid + "@onlyus.local\r\n")
	b.WriteString("DTSTAMP:" + time.Now().UTC().Format("20060102T150405Z") + "\r\n")
	b.WriteString(dtStartLine + "\r\n")
	b.WriteString(dtEndLine + "\r\n")
	b.WriteString("SUMMARY:" + escapeICSText(title) + "\r\n")
	if strings.TrimSpace(description) != "" {
		b.WriteString("DESCRIPTION:" + escapeICSText(strings.TrimSpace(description)) + "\r\n")
	}
	if strings.TrimSpace(location) != "" {
		b.WriteString("LOCATION:" + escapeICSText(strings.TrimSpace(location)) + "\r\n")
	}
	b.WriteString("END:VEVENT")
	return b.String(), nil
}

func (s *Server) handleAddCalendarEvents(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		CalendarIDs        []string `json:"calendarIds"`
		CreateCalendarName string   `json:"createCalendarName"`
		Events             []struct {
			Title       string `json:"title"`
			Start       string `json:"start"`
			End         string `json:"end"`
			AllDay      bool   `json:"allDay"`
			Description string `json:"description"`
			Location    string `json:"location"`
		} `json:"events"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if len(in.Events) == 0 {
		writeError(w, http.StatusBadRequest, "at least one event is required")
		return
	}
	if len(in.Events) > 20 {
		writeError(w, http.StatusBadRequest, "too many events in one request")
		return
	}

	blocks := make([]string, 0, len(in.Events))
	for i, ev := range in.Events {
		uid := fmt.Sprintf("onlyus-%d-%d", time.Now().UTC().UnixNano(), i)
		blk, berr := buildVEventBlock(uid, ev.Title, ev.Start, ev.End, ev.AllDay, ev.Description, ev.Location)
		if berr != nil {
			writeError(w, http.StatusBadRequest, berr.Error())
			return
		}
		blocks = append(blocks, blk)
	}
	combined := strings.Join(blocks, "\r\n")

	targetIDs := make([]string, 0, len(in.CalendarIDs)+1)
	seen := make(map[string]bool)
	for _, cid := range in.CalendarIDs {
		cid = strings.TrimSpace(cid)
		if cid != "" && !seen[cid] {
			seen[cid] = true
			targetIDs = append(targetIDs, cid)
		}
	}

	var createdCal *store.CalendarSubscription
	if name := strings.TrimSpace(in.CreateCalendarName); name != "" {
		icsDoc := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//OnlyUs//Poll Calendar//EN\r\n" + combined + "\r\nEND:VCALENDAR\r\n"
		cal, cerr := s.Store.CreateCalendar(store.CreateCalendarInput{
			UserID:  u.ID,
			Name:    name,
			ICSData: icsDoc,
			Color:   "#10b981",
		})
		if cerr != nil {
			writeStoreError(w, cerr)
			return
		}
		createdCal = &cal
	}

	if len(targetIDs) == 0 && createdCal == nil {
		writeError(w, http.StatusBadRequest, "select at least one calendar")
		return
	}

	updated := make([]store.CalendarSubscription, 0, len(targetIDs)+1)
	if createdCal != nil {
		updated = append(updated, *createdCal)
	}
	for _, cid := range targetIDs {
		cal, aerr := s.Store.AppendCalendarEvents(cid, u.ID, combined)
		if aerr != nil {
			writeStoreError(w, aerr)
			return
		}
		updated = append(updated, cal)
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":         true,
		"addedCount": len(in.Events),
		"calendars":  updated,
	})
}

func (s *Server) fetchICSFeed(ctx context.Context, rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("invalid iCal URL")
	}
	if !s.AllowPrivateCalendarURLs {
		if err := validatePublicHost(ctx, u.Hostname()); err != nil {
			return "", err
		}
	}
	reqCtx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "OnlyUs-Calendar/1.0")
	req.Header.Set("Accept", "text/calendar, text/plain, */*")

	client := &http.Client{
		Timeout: 14 * time.Second,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return fmt.Errorf("too many redirects")
			}
			if !s.AllowPrivateCalendarURLs {
				return validatePublicHost(r.Context(), r.URL.Hostname())
			}
			return nil
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("upstream returned HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, store.MaxCalendarICSBytes))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func validatePublicHost(ctx context.Context, host string) error {
	host = strings.TrimSpace(host)
	if host == "" {
		return fmt.Errorf("empty host")
	}
	low := strings.ToLower(host)
	if low == "localhost" || strings.HasSuffix(low, ".localhost") || strings.HasSuffix(low, ".local") {
		return fmt.Errorf("private host blocked")
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return fmt.Errorf("host lookup failed: %w", err)
	}
	for _, ip := range ips {
		if ip.IP.IsLoopback() || ip.IP.IsPrivate() || ip.IP.IsLinkLocalUnicast() || ip.IP.IsLinkLocalMulticast() || ip.IP.IsUnspecified() {
			return fmt.Errorf("private network address blocked")
		}
	}
	return nil
}

// =========================================================================
// Pure-Go RFC 5545 iCalendar (.ics) Parser & RRULE Expander
// =========================================================================

type rawVEvent struct {
	uid        string
	summary    string
	desc       string
	location   string
	url        string
	dtStartRaw string
	dtStartPar map[string]string
	dtEndRaw   string
	dtEndPar   map[string]string
	duration   string
	rrule      string
}

func unfoldICSLines(raw string) []string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	lines := strings.Split(raw, "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		if len(l) > 0 && (l[0] == ' ' || l[0] == '\t') && len(out) > 0 {
			out[len(out)-1] += l[1:]
		} else {
			out = append(out, l)
		}
	}
	return out
}

func unescapeICSText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			switch s[i] {
			case 'n', 'N':
				b.WriteByte('\n')
			case ',', ';', '\\':
				b.WriteByte(s[i])
			default:
				b.WriteByte('\\')
				b.WriteByte(s[i])
			}
		} else {
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

func parseICSPropLine(line string) (name string, params map[string]string, value string, ok bool) {
	colon := strings.IndexByte(line, ':')
	if colon <= 0 {
		return "", nil, "", false
	}
	left := line[:colon]
	value = line[colon+1:]
	parts := strings.Split(left, ";")
	name = strings.ToUpper(strings.TrimSpace(parts[0]))
	params = make(map[string]string)
	for _, p := range parts[1:] {
		if eq := strings.IndexByte(p, '='); eq > 0 {
			k := strings.ToUpper(strings.TrimSpace(p[:eq]))
			v := strings.Trim(strings.TrimSpace(p[eq+1:]), `"`)
			params[k] = v
		}
	}
	return name, params, value, true
}

func parseICSTime(val string, params map[string]string) (time.Time, bool, bool) {
	val = strings.TrimSpace(val)
	if val == "" {
		return time.Time{}, false, false
	}
	// All-day date: YYYYMMDD
	if len(val) == 8 || strings.EqualFold(params["VALUE"], "DATE") {
		if len(val) >= 8 {
			t, err := time.Parse("20060102", val[:8])
			if err == nil {
				return t.UTC(), true, true
			}
		}
		return time.Time{}, false, false
	}
	// UTC timestamp: YYYYMMDDTHHMMSSZ
	if strings.HasSuffix(val, "Z") || strings.HasSuffix(val, "z") {
		t, err := time.Parse("20060102T150405Z", strings.ToUpper(val))
		if err == nil {
			return t.UTC(), false, true
		}
	}
	// Floating or TZID timestamp: YYYYMMDDTHHMMSS
	loc := time.UTC
	if tzid := params["TZID"]; tzid != "" {
		if l, err := time.LoadLocation(tzid); err == nil {
			loc = l
		}
	}
	t, err := time.ParseInLocation("20060102T150405", strings.ToUpper(val), loc)
	if err == nil {
		return t.UTC(), false, true
	}
	return time.Time{}, false, false
}

func parseICSDuration(d string) time.Duration {
	d = strings.ToUpper(strings.TrimSpace(d))
	if !strings.HasPrefix(d, "P") && !strings.HasPrefix(d, "+P") {
		return 0
	}
	d = strings.TrimPrefix(d, "+")
	d = strings.TrimPrefix(d, "P")
	var total time.Duration
	num := 0
	inTime := false
	for i := 0; i < len(d); i++ {
		c := d[i]
		if c == 'T' {
			inTime = true
			continue
		}
		if c >= '0' && c <= '9' {
			num = num*10 + int(c-'0')
			continue
		}
		switch c {
		case 'W':
			total += time.Duration(num) * 7 * 24 * time.Hour
		case 'D':
			total += time.Duration(num) * 24 * time.Hour
		case 'H':
			total += time.Duration(num) * time.Hour
		case 'M':
			if inTime {
				total += time.Duration(num) * time.Minute
			}
		case 'S':
			total += time.Duration(num) * time.Second
		}
		num = 0
	}
	return total
}

func parseICSEvents(raw string, cal store.CalendarSubscription, from, to time.Time) []CalendarEvent {
	lines := unfoldICSLines(raw)
	var vEvents []rawVEvent
	var cur *rawVEvent
	depth := 0 // skip nested VALARM blocks

	for _, line := range lines {
		trim := strings.TrimSpace(line)
		upper := strings.ToUpper(trim)
		if upper == "BEGIN:VEVENT" {
			cur = &rawVEvent{}
			depth = 1
			continue
		}
		if cur == nil {
			continue
		}
		if strings.HasPrefix(upper, "BEGIN:") {
			depth++
			continue
		}
		if strings.HasPrefix(upper, "END:") {
			depth--
			if depth == 0 && upper == "END:VEVENT" {
				vEvents = append(vEvents, *cur)
				cur = nil
			}
			continue
		}
		if depth != 1 {
			continue
		}
		name, params, val, ok := parseICSPropLine(line)
		if !ok {
			continue
		}
		switch name {
		case "UID":
			cur.uid = strings.TrimSpace(val)
		case "SUMMARY":
			cur.summary = unescapeICSText(val)
		case "DESCRIPTION":
			cur.desc = unescapeICSText(val)
		case "LOCATION":
			cur.location = unescapeICSText(val)
		case "URL":
			cur.url = strings.TrimSpace(val)
		case "DTSTART":
			cur.dtStartRaw = val
			cur.dtStartPar = params
		case "DTEND":
			cur.dtEndRaw = val
			cur.dtEndPar = params
		case "DURATION":
			cur.duration = val
		case "RRULE":
			cur.rrule = val
		}
	}

	out := make([]CalendarEvent, 0, len(vEvents))
	for idx, ve := range vEvents {
		startT, allDay, ok := parseICSTime(ve.dtStartRaw, ve.dtStartPar)
		if !ok {
			continue
		}
		var dur time.Duration
		if ve.dtEndRaw != "" {
			if endT, _, okEnd := parseICSTime(ve.dtEndRaw, ve.dtEndPar); okEnd && endT.After(startT) {
				dur = endT.Sub(startT)
			}
		} else if ve.duration != "" {
			dur = parseICSDuration(ve.duration)
		}
		if dur <= 0 {
			if allDay {
				dur = 24 * time.Hour
			} else {
				dur = time.Hour
			}
		}
		title := strings.TrimSpace(ve.summary)
		if title == "" {
			title = "(Untitled Event)"
		}
		baseID := ve.uid
		if baseID == "" {
			baseID = fmt.Sprintf("%s-%d", cal.ID, idx)
		}

		occurrences := expandOccurrences(startT, dur, ve.rrule, from, to)
		for occIdx, occStart := range occurrences {
			occEnd := occStart.Add(dur)
			// Skip if completely outside [from, to)
			if !occEnd.After(from) || !occStart.Before(to) {
				continue
			}
			// Expand multi-day all-day events across each day they span (up to 14 days per event)
			if allDay {
				days := int(dur / (24 * time.Hour))
				if days < 1 {
					days = 1
				}
				if days > 14 {
					days = 14
				}
				for d := 0; d < days; d++ {
					dayT := occStart.AddDate(0, 0, d)
					if dayT.Before(from) || !dayT.Before(to) {
						continue
					}
					out = append(out, CalendarEvent{
						ID:            fmt.Sprintf("%s:%d:%d", baseID, occIdx, d),
						CalendarID:    cal.ID,
						CalendarName:  cal.Name,
						CalendarColor: cal.Color,
						Title:         title,
						Description:   ve.desc,
						Location:      ve.location,
						URL:           ve.url,
						Start:         occStart.Format("2006-01-02"),
						End:           occEnd.Format("2006-01-02"),
						DateKey:       dayT.Format("2006-01-02"),
						AllDay:        true,
						Recurring:     ve.rrule != "",
					})
				}
			} else {
				out = append(out, CalendarEvent{
					ID:            fmt.Sprintf("%s:%d", baseID, occIdx),
					CalendarID:    cal.ID,
					CalendarName:  cal.Name,
					CalendarColor: cal.Color,
					Title:         title,
					Description:   ve.desc,
					Location:      ve.location,
					URL:           ve.url,
					Start:         occStart.UTC().Format(time.RFC3339),
					End:           occEnd.UTC().Format(time.RFC3339),
					DateKey:       occStart.UTC().Format("2006-01-02"),
					AllDay:        false,
					Recurring:     ve.rrule != "",
				})
			}
		}
	}
	return out
}

func expandOccurrences(start time.Time, dur time.Duration, rrule string, from, to time.Time) []time.Time {
	rrule = strings.TrimSpace(rrule)
	if rrule == "" {
		return []time.Time{start}
	}
	parts := make(map[string]string)
	for _, kv := range strings.Split(rrule, ";") {
		if eq := strings.IndexByte(kv, '='); eq > 0 {
			parts[strings.ToUpper(strings.TrimSpace(kv[:eq]))] = strings.ToUpper(strings.TrimSpace(kv[eq+1:]))
		}
	}
	freq := parts["FREQ"]
	if freq == "" {
		return []time.Time{start}
	}
	interval := 1
	if iv, err := strconv.Atoi(parts["INTERVAL"]); err == nil && iv > 0 {
		interval = iv
	}
	maxCount := 0
	if c, err := strconv.Atoi(parts["COUNT"]); err == nil && c > 0 {
		maxCount = c
	}
	var until time.Time
	if uStr := parts["UNTIL"]; uStr != "" {
		if ut, _, ok := parseICSTime(uStr, nil); ok {
			until = ut.Add(24 * time.Hour)
		}
	}

	// Parse optional BYDAY for WEEKLY recurrences
	var byDays []time.Weekday
	if bd := parts["BYDAY"]; bd != "" && freq == "WEEKLY" {
		dayMap := map[string]time.Weekday{
			"SU": time.Sunday, "MO": time.Monday, "TU": time.Tuesday,
			"WE": time.Wednesday, "TH": time.Thursday, "FR": time.Friday, "SA": time.Saturday,
		}
		for _, tok := range strings.Split(bd, ",") {
			if len(tok) >= 2 {
				if wd, ok := dayMap[tok[len(tok)-2:]]; ok {
					byDays = append(byDays, wd)
				}
			}
		}
	}

	var out []time.Time
	const hardCap = 400
	emitted := 0

	// Weekly with BYDAY expands matching weekdays each interval week
	if freq == "WEEKLY" && len(byDays) > 0 {
		weekStart := start.AddDate(0, 0, -int(start.Weekday()))
		for step := 0; step < 5000; step++ {
			ws := weekStart.AddDate(0, 0, step*7*interval)
			if ws.After(to) {
				break
			}
			if !until.IsZero() && ws.After(until) {
				break
			}
			for _, wd := range byDays {
				cand := ws.AddDate(0, 0, int(wd))
				if cand.Before(start) {
					continue
				}
				if !until.IsZero() && cand.After(until) {
					return out
				}
				emitted++
				if maxCount > 0 && emitted > maxCount {
					return out
				}
				if cand.Add(dur).After(from) && cand.Before(to) {
					out = append(out, cand)
					if len(out) >= hardCap {
						return out
					}
				}
			}
		}
		return out
	}

	cur := start
	for step := 0; step < 10000; step++ {
		if cur.After(to) {
			break
		}
		if !until.IsZero() && cur.After(until) {
			break
		}
		emitted++
		if maxCount > 0 && emitted > maxCount {
			break
		}
		if cur.Add(dur).After(from) && cur.Before(to) {
			out = append(out, cur)
			if len(out) >= hardCap {
				break
			}
		}
		switch freq {
		case "DAILY":
			cur = cur.AddDate(0, 0, interval)
		case "WEEKLY":
			cur = cur.AddDate(0, 0, 7*interval)
		case "MONTHLY":
			cur = cur.AddDate(0, interval, 0)
		case "YEARLY":
			cur = cur.AddDate(interval, 0, 0)
		default:
			return out
		}
	}
	return out
}
