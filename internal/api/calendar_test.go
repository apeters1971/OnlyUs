package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

const sampleICSFeed = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//OnlyUs Test//EN
BEGIN:VEVENT
UID:ev-allday-1@test
DTSTART;VALUE=DATE:20261231
DTEND;VALUE=DATE:20270101
SUMMARY:New Year\'s Eve\, Party
LOCATION:Zurich\, CH
DESCRIPTION:Line 1\nLine 2
END:VEVENT
BEGIN:VEVENT
UID:ev-standup@test
DTSTART:20261201T090000Z
DTEND:20261201T093000Z
RRULE:FREQ=WEEKLY;INTERVAL=1;COUNT=4
SUMMARY:Weekly Engineering Standup
LOCATION:OnlyUs Video Room
END:VEVENT
END:VCALENDAR
`

func TestCalendarsCRUDAndICSFeedParsing(t *testing.T) {
	mockICS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
		_, _ = io.WriteString(w, sampleICSFeed)
	}))
	defer mockICS.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "cal-test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret"}, nil, nil)
	srv.AllowPrivateCalendarURLs = true
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@cal.test")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@cal.test")

	// 1. Add URL-backed iCal subscription
	addBody, _ := json.Marshal(map[string]any{
		"name":  "Team Schedule",
		"url":   mockICS.URL + "/team.ics",
		"color": "#3b82f6",
	})
	res, err := alice.Post(ts.URL+"/api/calendars", "application/json", bytes.NewReader(addBody))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create url calendar failed: %v %v", err, res)
	}
	var c1 struct {
		Calendar store.CalendarSubscription `json:"calendar"`
	}
	_ = json.NewDecoder(res.Body).Decode(&c1)
	res.Body.Close()

	// 2. Add uploaded/pasted local .ics calendar
	localBody, _ := json.Marshal(map[string]any{
		"name":    "Local Holidays",
		"icsData": "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:h1\r\nDTSTART;VALUE=DATE:20261225\r\nSUMMARY:Christmas Day\r\nEND:VEVENT\r\nEND:VCALENDAR",
		"color":   "#10b981",
	})
	res, err = alice.Post(ts.URL+"/api/calendars", "application/json", bytes.NewReader(localBody))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create local calendar failed: %v %v", err, res)
	}
	var c2 struct {
		Calendar store.CalendarSubscription `json:"calendar"`
	}
	_ = json.NewDecoder(res.Body).Decode(&c2)
	res.Body.Close()

	// 3. Fetch events for December 2026 on URL calendar (1 all-day NYE + 4 weekly standups = 5 events!)
	evRes, err := alice.Get(ts.URL + "/api/calendars/" + c1.Calendar.ID + "/events?from=2026-12-01&to=2026-12-31")
	if err != nil || evRes.StatusCode != http.StatusOK {
		t.Fatalf("get calendar events failed: %v %v", err, evRes)
	}
	var evOut struct {
		Events []CalendarEvent `json:"events"`
	}
	_ = json.NewDecoder(evRes.Body).Decode(&evOut)
	evRes.Body.Close()
	if len(evOut.Events) != 5 {
		t.Fatalf("expected 5 parsed events (4 weekly + 1 NYE), got %d: %+v", len(evOut.Events), evOut.Events)
	}
	foundNYE := false
	for _, ev := range evOut.Events {
		if ev.DateKey == "2026-12-31" && ev.AllDay && strings.Contains(ev.Title, "New Year") && strings.Contains(ev.Location, "Zurich, CH") {
			foundNYE = true
		}
	}
	if !foundNYE {
		t.Fatalf("expected unescaped NYE all-day event in events: %+v", evOut.Events)
	}

	// 4. Combined "All Calendars" events endpoint returns all 6 December events (5 + Christmas)
	allRes, err := alice.Get(ts.URL + "/api/calendars/events?from=2026-12-01&to=2026-12-31")
	if err != nil || allRes.StatusCode != http.StatusOK {
		t.Fatalf("get all calendar events failed: %v %v", err, allRes)
	}
	var allOut struct {
		Events []CalendarEvent `json:"events"`
	}
	_ = json.NewDecoder(allRes.Body).Decode(&allOut)
	allRes.Body.Close()
	if len(allOut.Events) != 6 {
		t.Fatalf("expected 6 combined events, got %d", len(allOut.Events))
	}

	// 4b. Add a date-poll event to BOTH connected calendars (URL feed + local .ics) at once!
	addEvBody, _ := json.Marshal(map[string]any{
		"calendarIds": []string{c1.Calendar.ID, c2.Calendar.ID},
		"events": []map[string]any{
			{
				"title":       "Team Dinner (Poll Result)",
				"start":       "2026-12-20T18:00:00Z",
				"end":         "2026-12-20T20:30:00Z",
				"allDay":      false,
				"location":    "Bistro Central",
				"description": "Table booked via OnlyUs poll",
			},
		},
	})
	addEvRes, err := alice.Post(ts.URL+"/api/calendars/events", "application/json", bytes.NewReader(addEvBody))
	if err != nil || addEvRes.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/calendars/events failed: %v %v", err, addEvRes)
	}
	addEvRes.Body.Close()

	// Both calendars should now include the newly added Team Dinner event (6 + 2 = 8 total events)
	allRes2, err := alice.Get(ts.URL + "/api/calendars/events?from=2026-12-01&to=2026-12-31")
	if err != nil || allRes2.StatusCode != http.StatusOK {
		t.Fatalf("get all calendar events after add failed: %v %v", err, allRes2)
	}
	var allOut2 struct {
		Events []CalendarEvent `json:"events"`
	}
	_ = json.NewDecoder(allRes2.Body).Decode(&allOut2)
	allRes2.Body.Close()
	if len(allOut2.Events) != 8 {
		t.Fatalf("expected 8 combined events after adding poll event to 2 calendars, got %d", len(allOut2.Events))
	}
	dinnerCount := 0
	for _, ev := range allOut2.Events {
		if ev.DateKey == "2026-12-20" && ev.Title == "Team Dinner (Poll Result)" && ev.Location == "Bistro Central" {
			dinnerCount++
		}
	}
	if dinnerCount != 2 {
		t.Fatalf("expected Team Dinner in both connected calendars, found %d", dinnerCount)
	}

	// 5. Bob cannot access or delete Alice's calendar
	bobRes, _ := bob.Get(ts.URL + "/api/calendars/" + c1.Calendar.ID + "/events?from=2026-12-01&to=2026-12-31")
	if bobRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for another user's calendar, got %d", bobRes.StatusCode)
	}
	bobRes.Body.Close()

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/calendars/"+c1.Calendar.ID, nil)
	delRes, _ := alice.Do(delReq)
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting own calendar, got %d", delRes.StatusCode)
	}
	delRes.Body.Close()
}
