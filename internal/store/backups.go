package store

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const MaxChatBackupBytes = 64 << 20 // 64 MiB per encrypted chat backup snapshot

type ChatBackupMeta struct {
	ID              string    `json:"id"`
	UserID          string    `json:"userId"`
	Label           string    `json:"label"`
	SizeBytes       int64     `json:"sizeBytes"`
	ConvCount       int       `json:"convCount"`
	MsgCount        int       `json:"msgCount"`
	BiometricSigned bool      `json:"biometricSigned"`
	BiometricDevice string    `json:"biometricDevice,omitempty"`
	CreatedAt       time.Time `json:"createdAt"`
}

func (s *Store) SaveChatBackup(userID, label string, convCount, msgCount int, bioSigned bool, bioDevice string, data []byte) (ChatBackupMeta, error) {
	if len(data) == 0 {
		return ChatBackupMeta{}, fmt.Errorf("backup payload is empty")
	}
	if len(data) > MaxChatBackupBytes {
		return ChatBackupMeta{}, fmt.Errorf("backup exceeds 64 MiB limit")
	}
	label = strings.TrimSpace(label)
	if len(label) > 100 {
		label = label[:100]
	}
	bioDevice = strings.TrimSpace(bioDevice)
	if len(bioDevice) > 80 {
		bioDevice = bioDevice[:80]
	}
	id := "bkp_" + newID()
	fileName := "backup-" + id + ".json"
	fullPath := filepath.Join(s.mediaDir, fileName)
	if err := os.WriteFile(fullPath, data, 0o600); err != nil {
		return ChatBackupMeta{}, fmt.Errorf("write backup file: %w", err)
	}
	now := time.Now().UTC()
	bioInt := 0
	if bioSigned {
		bioInt = 1
	}
	_, err := s.db.Exec(
		`INSERT INTO chat_backups (id, user_id, label, file_name, size_bytes, conv_count, msg_count, biometric_signed, biometric_device, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, userID, label, fileName, int64(len(data)), convCount, msgCount, bioInt, bioDevice, now.Format(time.RFC3339Nano),
	)
	if err != nil {
		_ = os.Remove(fullPath)
		return ChatBackupMeta{}, err
	}
	return ChatBackupMeta{
		ID:              id,
		UserID:          userID,
		Label:           label,
		SizeBytes:       int64(len(data)),
		ConvCount:       convCount,
		MsgCount:        msgCount,
		BiometricSigned: bioSigned,
		BiometricDevice: bioDevice,
		CreatedAt:       now,
	}, nil
}

func (s *Store) ListChatBackups(userID string) ([]ChatBackupMeta, error) {
	rows, err := s.db.Query(
		`SELECT id, user_id, label, size_bytes, conv_count, msg_count, biometric_signed, biometric_device, created_at
		 FROM chat_backups
		 WHERE user_id = ?
		 ORDER BY created_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ChatBackupMeta, 0)
	for rows.Next() {
		var m ChatBackupMeta
		var bioInt int
		var createdStr string
		if err := rows.Scan(&m.ID, &m.UserID, &m.Label, &m.SizeBytes, &m.ConvCount, &m.MsgCount, &bioInt, &m.BiometricDevice, &createdStr); err != nil {
			return nil, err
		}
		m.BiometricSigned = bioInt != 0
		m.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) ReadChatBackup(id, userID string) (ChatBackupMeta, []byte, error) {
	var m ChatBackupMeta
	var fileName, createdStr string
	var bioInt int
	err := s.db.QueryRow(
		`SELECT id, user_id, label, file_name, size_bytes, conv_count, msg_count, biometric_signed, biometric_device, created_at
		 FROM chat_backups
		 WHERE id = ? AND user_id = ?`,
		id, userID,
	).Scan(&m.ID, &m.UserID, &m.Label, &fileName, &m.SizeBytes, &m.ConvCount, &m.MsgCount, &bioInt, &m.BiometricDevice, &createdStr)
	if err == sql.ErrNoRows {
		return ChatBackupMeta{}, nil, ErrNotFound
	}
	if err != nil {
		return ChatBackupMeta{}, nil, err
	}
	m.BiometricSigned = bioInt != 0
	m.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)

	data, err := os.ReadFile(filepath.Join(s.mediaDir, filepath.Base(fileName)))
	if err != nil {
		return ChatBackupMeta{}, nil, ErrNotFound
	}
	return m, data, nil
}

func (s *Store) DeleteChatBackup(id, userID string) error {
	var fileName string
	err := s.db.QueryRow(`SELECT file_name FROM chat_backups WHERE id = ? AND user_id = ?`, id, userID).Scan(&fileName)
	if err == sql.ErrNoRows {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM chat_backups WHERE id = ? AND user_id = ?`, id, userID); err != nil {
		return err
	}
	if fileName != "" {
		_ = os.Remove(filepath.Join(s.mediaDir, filepath.Base(fileName)))
	}
	return nil
}
