package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func TestLocationsDefaultOffOnlineP2POnlyAndOfflineController(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "loc-test.db"))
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
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@loc.test")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@loc.test")

	// 1. Default shareMode must be "off" with zero controller locations.
	res, err := alice.Get(ts.URL + "/api/locations")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/locations failed: %v %v", err, res)
	}
	var out struct {
		MySetting           store.UserLocation      `json:"mySetting"`
		ControllerLocations []controllerLocationDTO `json:"controllerLocations"`
	}
	_ = json.NewDecoder(res.Body).Decode(&out)
	res.Body.Close()
	if out.MySetting.ShareMode != store.LocationShareOff || len(out.ControllerLocations) != 0 {
		t.Fatalf("expected default off and empty locations, got %+v", out)
	}

	// 2. Switching to "online" (P2P-only) must reject controller coordinate storage!
	putJSON := func(c *http.Client, path string, body any) *http.Response {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPut, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := c.Do(req)
		if err != nil {
			t.Fatalf("PUT %s failed: %v", path, err)
		}
		return r
	}

	rMode := putJSON(alice, "/api/locations/settings", map[string]any{"shareMode": "online"})
	if rMode.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 setting online mode, got %d", rMode.StatusCode)
	}
	rMode.Body.Close()

	rUploadOnline := putJSON(alice, "/api/locations/me", map[string]any{
		"lat": 48.1351, "lng": 11.5820, "accuracy": 18, "source": "gps",
	})
	if rUploadOnline.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 rejecting controller upload in online P2P-only mode, got %d", rUploadOnline.StatusCode)
	}
	rUploadOnline.Body.Close()

	// 3. Switching to "offline" allows storing coordinates on controller and Bob sees them.
	rOffline := putJSON(alice, "/api/locations/settings", map[string]any{"shareMode": "offline"})
	if rOffline.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 setting offline mode, got %d", rOffline.StatusCode)
	}
	rOffline.Body.Close()

	rUpload := putJSON(alice, "/api/locations/me", map[string]any{
		"lat": 48.1351, "lng": 11.5820, "accuracy": 18, "source": "gps",
	})
	if rUpload.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 saving offline location, got %d", rUpload.StatusCode)
	}
	rUpload.Body.Close()

	bobRes, _ := bob.Get(ts.URL + "/api/locations")
	var bobOut struct {
		ControllerLocations []controllerLocationDTO `json:"controllerLocations"`
	}
	_ = json.NewDecoder(bobRes.Body).Decode(&bobOut)
	bobRes.Body.Close()
	if len(bobOut.ControllerLocations) != 1 || bobOut.ControllerLocations[0].Nickname != "Alice" || bobOut.ControllerLocations[0].Source != "gps" {
		t.Fatalf("expected Bob to see Alice's offline controller location, got %+v", bobOut.ControllerLocations)
	}

	// 4. Switching back to "off" immediately wipes Alice's coordinates from the controller.
	rOff := putJSON(alice, "/api/locations/settings", map[string]any{"shareMode": "off"})
	rOff.Body.Close()

	bobRes2, _ := bob.Get(ts.URL + "/api/locations")
	var bobOut2 struct {
		ControllerLocations []controllerLocationDTO `json:"controllerLocations"`
	}
	_ = json.NewDecoder(bobRes2.Body).Decode(&bobOut2)
	bobRes2.Body.Close()
	if len(bobOut2.ControllerLocations) != 0 {
		t.Fatalf("expected Alice's coordinates wiped after setting mode to off, got %+v", bobOut2.ControllerLocations)
	}
}

func TestIPApproxLocationEndpoint(t *testing.T) {
	mockGeo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"latitude":  "46.2596",
			"longitude": "6.1105",
			"accuracy":  10,
			"city":      "Ferney-Voltaire",
			"country":   "France",
		})
	}))
	defer mockGeo.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "loc-ip-test.db"))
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
	srv.IPGeoURL = mockGeo.URL
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@ipgeo.test")
	res, err := alice.Get(ts.URL + "/api/locations/ip-approx")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("ip-approx failed: %v %v", err, res)
	}
	var out ipGeoResult
	_ = json.NewDecoder(res.Body).Decode(&out)
	res.Body.Close()
	if out.Source != "ip" || out.City != "Ferney-Voltaire" || out.Lat < 46.2 || out.Lng < 6.1 {
		t.Fatalf("unexpected ip geo result: %+v", out)
	}
}

func TestTagModeCreateReplaceAndDelete(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "loc-tag-test.db"))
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
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@tag.test")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@tag.test")

	putJSON := func(c *http.Client, path string, body any) *http.Response {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPut, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		r, err := c.Do(req)
		if err != nil {
			t.Fatalf("PUT %s: %v", path, err)
		}
		return r
	}

	// Enable Tag Mode
	r := putJSON(alice, "/api/locations/settings", map[string]any{"shareMode": "tag"})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("set tag mode status %d", r.StatusCode)
	}
	r.Body.Close()

	// Place sticky tag #1
	r = putJSON(alice, "/api/locations/me", map[string]any{"lat": 47.3769, "lng": 8.5417, "accuracy": 0, "source": "tag"})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("save tag status %d", r.StatusCode)
	}
	r.Body.Close()

	// Bob sees Alice's sticky tag with transport="tag" & source="tag"
	bobRes, _ := bob.Get(ts.URL + "/api/locations")
	var bobOut struct {
		ControllerLocations []controllerLocationDTO `json:"controllerLocations"`
	}
	_ = json.NewDecoder(bobRes.Body).Decode(&bobOut)
	bobRes.Body.Close()
	if len(bobOut.ControllerLocations) != 1 || bobOut.ControllerLocations[0].Transport != "tag" || bobOut.ControllerLocations[0].Source != "tag" {
		t.Fatalf("expected Bob to see Alice's tag, got %+v", bobOut.ControllerLocations)
	}

	// Replace sticky tag #2
	r = putJSON(alice, "/api/locations/me", map[string]any{"lat": 46.2044, "lng": 6.1432, "accuracy": 0, "source": "tag"})
	r.Body.Close()

	// Delete sticky tag (stays in tag mode, but coordinates are removed)
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/locations/me", nil)
	delRes, err := alice.Do(delReq)
	if err != nil || delRes.StatusCode != http.StatusOK {
		t.Fatalf("delete tag failed: %v %v", err, delRes)
	}
	var delOut struct {
		MySetting store.UserLocation `json:"mySetting"`
	}
	_ = json.NewDecoder(delRes.Body).Decode(&delOut)
	delRes.Body.Close()
	if delOut.MySetting.ShareMode != store.LocationShareTag || delOut.MySetting.HasFix {
		t.Fatalf("expected shareMode=tag with hasFix=false after Delete, got %+v", delOut.MySetting)
	}

	bobRes2, _ := bob.Get(ts.URL + "/api/locations")
	var bobOut2 struct {
		ControllerLocations []controllerLocationDTO `json:"controllerLocations"`
	}
	_ = json.NewDecoder(bobRes2.Body).Decode(&bobOut2)
	bobRes2.Body.Close()
	if len(bobOut2.ControllerLocations) != 0 {
		t.Fatalf("expected tag removed from Bob's view after Delete, got %+v", bobOut2.ControllerLocations)
	}
}
