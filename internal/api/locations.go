package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

type controllerLocationDTO struct {
	UserID    string  `json:"userId"`
	Handle    string  `json:"handle"`
	Nickname  string  `json:"nickname"`
	Bio       string  `json:"bio"`
	HasPhoto  bool    `json:"hasPhoto"`
	ShareMode string  `json:"shareMode"`
	Online    bool    `json:"online"`
	IsSelf    bool    `json:"isSelf"`
	Transport string  `json:"transport"`
	Lat       float64 `json:"lat"`
	Lng       float64 `json:"lng"`
	Accuracy  float64 `json:"accuracy"`
	Source    string  `json:"source"`
	UpdatedAt string  `json:"updatedAt"`
}

func (s *Server) handleListLocations(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	myLoc, err := s.Store.GetUserLocation(u.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	allLocs, err := s.Store.ListUserLocations()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	users, err := s.Store.ListUsers()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	userByID := make(map[string]store.User, len(users))
	for _, usr := range users {
		userByID[usr.ID] = usr
	}
	onlineMap := s.Hub.OnlineMap()

	controllerLocs := make([]controllerLocationDTO, 0)
	onlineSharers := make([]string, 0)

	for _, loc := range allLocs {
		usr, ok := userByID[loc.UserID]
		if !ok {
			continue
		}
		isOnline := onlineMap[loc.UserID]
		// Advertise currently online sharers (both "online" P2P-only and "offline" auto modes) so
		// peers can establish direct P2P DataChannels for live location beacons.
		if isOnline && loc.UserID != u.ID && (loc.ShareMode == store.LocationShareOnline || loc.ShareMode == store.LocationShareOffline) {
			onlineSharers = append(onlineSharers, loc.UserID)
		}
		// "offline" and manual "tag" mode locations are stored on and served by the controller.
		if (loc.ShareMode == store.LocationShareOffline || loc.ShareMode == store.LocationShareTag) && loc.HasFix {
			transport := "controller"
			if loc.ShareMode == store.LocationShareTag {
				transport = "tag"
			}
			controllerLocs = append(controllerLocs, controllerLocationDTO{
				UserID:    usr.ID,
				Handle:    usr.Handle,
				Nickname:  usr.Nickname,
				Bio:       usr.Bio,
				HasPhoto:  usr.HasPhoto,
				ShareMode: loc.ShareMode,
				Online:    isOnline,
				IsSelf:    usr.ID == u.ID,
				Transport: transport,
				Lat:       loc.Lat,
				Lng:       loc.Lng,
				Accuracy:  loc.Accuracy,
				Source:    loc.Source,
				UpdatedAt: loc.UpdatedAt,
			})
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"mySetting":           myLoc,
		"controllerLocations": controllerLocs,
		"onlineSharers":       onlineSharers,
	})
}

func (s *Server) handleUpdateLocationSettings(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		ShareMode string `json:"shareMode"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json")
		return
	}
	loc, err := s.Store.SetUserLocationMode(u.ID, in.ShareMode)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "locationUpdate",
		Data: map[string]any{
			"userId":    u.ID,
			"shareMode": loc.ShareMode,
		},
	})
	writeJSON(w, http.StatusOK, map[string]any{"mySetting": loc})
}

func (s *Server) handleUpdateOfflineLocation(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Lat      float64 `json:"lat"`
		Lng      float64 `json:"lng"`
		Accuracy float64 `json:"accuracy"`
		Source   string  `json:"source"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json")
		return
	}
	if math.IsNaN(in.Lat) || math.IsInf(in.Lat, 0) || in.Lat < -90 || in.Lat > 90 ||
		math.IsNaN(in.Lng) || math.IsInf(in.Lng, 0) || in.Lng < -180 || in.Lng > 180 {
		writeError(w, http.StatusBadRequest, "invalid latitude or longitude")
		return
	}
	loc, err := s.Store.SaveOfflineUserLocation(u.ID, in.Lat, in.Lng, in.Accuracy, in.Source)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "locationUpdate",
		Data: map[string]any{
			"userId":    u.ID,
			"shareMode": loc.ShareMode,
		},
	})
	writeJSON(w, http.StatusOK, map[string]any{"mySetting": loc})
}

func (s *Server) handleDeleteLocationFix(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	loc, err := s.Store.ClearUserLocationFix(u.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "locationUpdate",
		Data: map[string]any{
			"userId":    u.ID,
			"shareMode": loc.ShareMode,
		},
	})
	writeJSON(w, http.StatusOK, map[string]any{"mySetting": loc})
}

type ipGeoResult struct {
	Lat      float64 `json:"lat"`
	Lng      float64 `json:"lng"`
	Accuracy float64 `json:"accuracy"`
	Source   string  `json:"source"`
	City     string  `json:"city,omitempty"`
	Country  string  `json:"country,omitempty"`
}

func extractPublicClientIP(r *http.Request) string {
	candidates := []string{
		strings.TrimSpace(r.Header.Get("CF-Connecting-IP")),
		strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0]),
		strings.TrimSpace(r.Header.Get("X-Real-IP")),
	}
	if host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr)); err == nil {
		candidates = append(candidates, host)
	} else {
		candidates = append(candidates, strings.TrimSpace(r.RemoteAddr))
	}
	for _, raw := range candidates {
		if raw == "" {
			continue
		}
		ip := net.ParseIP(raw)
		if ip == nil {
			continue
		}
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			continue
		}
		return ip.String()
	}
	return ""
}

func fetchIPGeoFromURL(ctx context.Context, targetURL string) (ipGeoResult, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return ipGeoResult{}, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "OnlyUs/1.0")
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return ipGeoResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ipGeoResult{}, fmt.Errorf("ip geo status %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return ipGeoResult{}, err
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return ipGeoResult{}, err
	}
	if okVal, exists := m["success"]; exists {
		if b, ok := okVal.(bool); ok && !b {
			return ipGeoResult{}, fmt.Errorf("ip geo lookup unsuccessful")
		}
	}
	parseNum := func(v any) (float64, bool) {
		switch t := v.(type) {
		case float64:
			return t, !math.IsNaN(t) && !math.IsInf(t, 0)
		case string:
			f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
			return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
		default:
			return 0, false
		}
	}
	lat, okLat := parseNum(m["latitude"])
	if !okLat {
		lat, okLat = parseNum(m["lat"])
	}
	lng, okLng := parseNum(m["longitude"])
	if !okLng {
		lng, okLng = parseNum(m["lon"])
	}
	if !okLng {
		lng, okLng = parseNum(m["lng"])
	}
	if !okLat || !okLng || lat < -90 || lat > 90 || lng < -180 || lng > 180 {
		return ipGeoResult{}, fmt.Errorf("invalid coordinates from ip geo")
	}
	accMeters := 10000.0
	if km, ok := parseNum(m["accuracy"]); ok && km > 0 {
		if km < 500 {
			accMeters = km * 1000
		} else {
			accMeters = km
		}
	}
	strVal := func(k string) string {
		if s, ok := m[k].(string); ok {
			return strings.TrimSpace(s)
		}
		return ""
	}
	return ipGeoResult{
		Lat:      lat,
		Lng:      lng,
		Accuracy: accMeters,
		Source:   "ip",
		City:     strVal("city"),
		Country:  strVal("country"),
	}, nil
}

// handleIPLocationApprox resolves an approximate city-level location from the requester's public IP
// when browser GPS/Wi-Fi geolocation is unavailable or denied. It does NOT store anything on the server.
func (s *Server) handleIPLocationApprox(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()

	var urls []string
	if strings.TrimSpace(s.IPGeoURL) != "" {
		urls = []string{strings.TrimSpace(s.IPGeoURL)}
	} else {
		clientIP := extractPublicClientIP(r)
		if clientIP != "" {
			esc := url.PathEscape(clientIP)
			urls = []string{
				"https://get.geojs.io/v1/ip/geo/" + esc + ".json",
				"https://ipwho.is/" + esc,
			}
		} else {
			urls = []string{
				"https://get.geojs.io/v1/ip/geo.json",
				"https://ipwho.is/",
			}
		}
	}

	var lastErr error
	for _, u := range urls {
		res, err := fetchIPGeoFromURL(ctx, u)
		if err == nil {
			writeJSON(w, http.StatusOK, res)
			return
		}
		lastErr = err
	}
	msg := "unable to determine approximate IP location"
	if lastErr != nil {
		msg = lastErr.Error()
	}
	writeError(w, http.StatusBadGateway, msg)
}
