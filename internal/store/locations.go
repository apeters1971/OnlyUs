package store

import (
	"database/sql"
	"errors"
	"strings"
)

const (
	LocationShareOff     = "off"
	LocationShareOnline  = "online"
	LocationShareOffline = "offline"
	LocationShareTag     = "tag"
)

type UserLocation struct {
	UserID    string  `json:"userId"`
	ShareMode string  `json:"shareMode"` // "off" | "online" | "offline" | "tag"
	Lat       float64 `json:"lat"`
	Lng       float64 `json:"lng"`
	Accuracy  float64 `json:"accuracy"`
	Source    string  `json:"source"` // "gps" | "wifi" | "ip" | "tag"
	HasFix    bool    `json:"hasFix"`
	UpdatedAt string  `json:"updatedAt"`
}

func NormalizeLocationShareMode(m string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(m)) {
	case "", LocationShareOff:
		return LocationShareOff, true
	case LocationShareOnline:
		return LocationShareOnline, true
	case LocationShareOffline:
		return LocationShareOffline, true
	case LocationShareTag:
		return LocationShareTag, true
	default:
		return "", false
	}
}

func (s *Store) GetUserLocation(userID string) (UserLocation, error) {
	var loc UserLocation
	var hasFix int
	err := s.db.QueryRow(`
		SELECT user_id, share_mode, lat, lng, accuracy, source, has_fix, updated_at
		FROM user_locations WHERE user_id = ?`, userID).
		Scan(&loc.UserID, &loc.ShareMode, &loc.Lat, &loc.Lng, &loc.Accuracy, &loc.Source, &hasFix, &loc.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return UserLocation{UserID: userID, ShareMode: LocationShareOff}, nil
	}
	if err != nil {
		return UserLocation{}, err
	}
	loc.HasFix = hasFix != 0
	return loc, nil
}

// SetUserLocationMode updates the user's location sharing mode.
// - "off" and "online": wipe any stored controller coordinates immediately (online is P2P-only).
// - "tag": switches to manual tag mode; clears any prior non-tag auto-tracked fix while preserving an existing tag.
// - "offline": switches to controller-persisted auto mode.
func (s *Store) SetUserLocationMode(userID, mode string) (UserLocation, error) {
	norm, ok := NormalizeLocationShareMode(mode)
	if !ok {
		return UserLocation{}, errors.New("invalid location share mode")
	}
	if norm == LocationShareOff || norm == LocationShareOnline {
		_, err := s.db.Exec(`
			INSERT INTO user_locations (user_id, share_mode, lat, lng, accuracy, source, has_fix, updated_at)
			VALUES (?, ?, 0, 0, 0, '', 0, '')
			ON CONFLICT(user_id) DO UPDATE SET
				share_mode = excluded.share_mode,
				lat = 0, lng = 0, accuracy = 0, source = '', has_fix = 0, updated_at = ''`,
			userID, norm)
		if err != nil {
			return UserLocation{}, err
		}
		return UserLocation{UserID: userID, ShareMode: norm}, nil
	}
	if norm == LocationShareTag {
		cur, err := s.GetUserLocation(userID)
		if err != nil {
			return UserLocation{}, err
		}
		if cur.HasFix && cur.Source == "tag" {
			_, err = s.db.Exec(`UPDATE user_locations SET share_mode = ? WHERE user_id = ?`, norm, userID)
		} else {
			_, err = s.db.Exec(`
				INSERT INTO user_locations (user_id, share_mode, lat, lng, accuracy, source, has_fix, updated_at)
				VALUES (?, ?, 0, 0, 0, '', 0, '')
				ON CONFLICT(user_id) DO UPDATE SET
					share_mode = excluded.share_mode,
					lat = 0, lng = 0, accuracy = 0, source = '', has_fix = 0, updated_at = ''`,
				userID, norm)
		}
		if err != nil {
			return UserLocation{}, err
		}
		return s.GetUserLocation(userID)
	}
	// Switching to "offline" keeps any existing fix if already present.
	_, err := s.db.Exec(`
		INSERT INTO user_locations (user_id, share_mode)
		VALUES (?, ?)
		ON CONFLICT(user_id) DO UPDATE SET share_mode = excluded.share_mode`,
		userID, norm)
	if err != nil {
		return UserLocation{}, err
	}
	return s.GetUserLocation(userID)
}

// SaveOfflineUserLocation persists coordinates on the controller when the user is in
// "offline" or "tag" mode (strictly rejects "off" and "online" P2P-only modes).
func (s *Store) SaveOfflineUserLocation(userID string, lat, lng, accuracy float64, source string) (UserLocation, error) {
	cur, err := s.GetUserLocation(userID)
	if err != nil {
		return UserLocation{}, err
	}
	if cur.ShareMode != LocationShareOffline && cur.ShareMode != LocationShareTag {
		return UserLocation{}, errors.New("controller location storage requires 'offline' or 'tag' share mode (online locations are P2P-only)")
	}
	src := strings.ToLower(strings.TrimSpace(source))
	if cur.ShareMode == LocationShareTag {
		src = "tag"
	} else if src != "gps" && src != "wifi" && src != "ip" {
		if accuracy > 0 && accuracy <= 65 {
			src = "gps"
		} else {
			src = "wifi"
		}
	}
	if accuracy < 0 {
		accuracy = 0
	}
	ts := fmtTime(now())
	_, err = s.db.Exec(`
		UPDATE user_locations
		SET lat = ?, lng = ?, accuracy = ?, source = ?, has_fix = 1, updated_at = ?
		WHERE user_id = ?`,
		lat, lng, accuracy, src, ts, userID)
	if err != nil {
		return UserLocation{}, err
	}
	return UserLocation{
		UserID:    userID,
		ShareMode: cur.ShareMode,
		Lat:       lat,
		Lng:       lng,
		Accuracy:  accuracy,
		Source:    src,
		HasFix:    true,
		UpdatedAt: ts,
	}, nil
}

// ClearUserLocationFix wipes the user's saved coordinates while preserving their current share_mode
// (used by "Delete" in Tag Mode).
func (s *Store) ClearUserLocationFix(userID string) (UserLocation, error) {
	cur, err := s.GetUserLocation(userID)
	if err != nil {
		return UserLocation{}, err
	}
	_, err = s.db.Exec(`
		INSERT INTO user_locations (user_id, share_mode, lat, lng, accuracy, source, has_fix, updated_at)
		VALUES (?, ?, 0, 0, 0, '', 0, '')
		ON CONFLICT(user_id) DO UPDATE SET
			lat = 0, lng = 0, accuracy = 0, source = '', has_fix = 0, updated_at = ''`,
		userID, cur.ShareMode)
	if err != nil {
		return UserLocation{}, err
	}
	return UserLocation{UserID: userID, ShareMode: cur.ShareMode}, nil
}

// ListUserLocations returns all user location records whose share_mode is not "off".
func (s *Store) ListUserLocations() ([]UserLocation, error) {
	rows, err := s.db.Query(`
		SELECT user_id, share_mode, lat, lng, accuracy, source, has_fix, updated_at
		FROM user_locations
		WHERE share_mode != 'off'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UserLocation
	for rows.Next() {
		var loc UserLocation
		var hasFix int
		if err := rows.Scan(&loc.UserID, &loc.ShareMode, &loc.Lat, &loc.Lng, &loc.Accuracy, &loc.Source, &hasFix, &loc.UpdatedAt); err != nil {
			return nil, err
		}
		loc.HasFix = hasFix != 0
		out = append(out, loc)
	}
	return out, rows.Err()
}
