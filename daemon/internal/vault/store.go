package vault

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	_ "modernc.org/sqlite"
)

const (
	tableVaultMeta       = "vault_meta"
	tableCredentials     = "credentials"
	tableCredentialHosts = "credential_hosts"

	createVaultMetaSQL = `CREATE TABLE vault_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) STRICT`
	createCredentialsSQL = `CREATE TABLE credentials (
  name TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  dummy TEXT NOT NULL UNIQUE,
  path_prefixes TEXT NOT NULL,
  placements TEXT NOT NULL,
  apply_to_http INTEGER NOT NULL DEFAULT 0 CHECK (apply_to_http IN (0, 1)),
  updated_at INTEGER NOT NULL,
  clean_response INTEGER NOT NULL DEFAULT 0 CHECK (clean_response IN (0, 1))
) STRICT`
	createCredentialHostsSQL = `CREATE TABLE credential_hosts (
  credential TEXT NOT NULL REFERENCES credentials(name) ON DELETE CASCADE,
  suffix TEXT NOT NULL,
  PRIMARY KEY (credential, suffix)
) STRICT`
)

var (
	credentialPragmas = []string{"foreign_keys(1)", fmt.Sprintf("busy_timeout(%d)", sqliteBusyTimeout)}
	storeInitSQLs     = []string{
		createVaultMetaSQL, createCredentialsSQL, createCredentialHostsSQL,
		`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`,
	}
	storeExpectedSchema = map[string][]expectedColumn{
		tableVaultMeta: {
			{name: "key", typ: "TEXT", notNull: true, pk: 1},
			{name: "value", typ: "INTEGER", notNull: true},
		},
		tableCredentials: {
			{name: "name", typ: "TEXT", notNull: true, pk: 1},
			{name: "secret", typ: "TEXT", notNull: true},
			{name: "dummy", typ: "TEXT", notNull: true},
			{name: "path_prefixes", typ: "TEXT", notNull: true},
			{name: "placements", typ: "TEXT", notNull: true},
			{name: "apply_to_http", typ: "INTEGER", notNull: true, defaultVal: "0"},
			{name: "updated_at", typ: "INTEGER", notNull: true},
			{name: "clean_response", typ: "INTEGER", notNull: true, defaultVal: "0"},
		},
		tableCredentialHosts: {
			{name: "credential", typ: "TEXT", notNull: true, pk: 1},
			{name: "suffix", typ: "TEXT", notNull: true, pk: 2},
		},
	}
)

type StoreOptions struct {
	SkipOwnerCheck bool
}

type Store struct {
	sqliteHandle
}

func OpenStore(path string, opts StoreOptions) (*Store, error) {
	var s *Store
	db, err := openValidatedSQLite(path, "凭据数据库", credentialPragmas, opts.SkipOwnerCheck, "数据库初始化", storeInitSQLs, func(db *sql.DB) error {
		if err := checkPragmaInt(db, "foreign_keys", 1); err != nil {
			return err
		}
		if err := checkPragmaInt(db, "busy_timeout", sqliteBusyTimeout); err != nil {
			return err
		}
		s = &Store{sqliteHandle: sqliteHandle{db: db, path: path, skipOwnerCheck: opts.SkipOwnerCheck}}
		if err := s.migrateSchema(); err != nil {
			return err
		}
		if err := s.validateSchema(); err != nil {
			return err
		}
		_, err := s.LoadSnapshot()
		return err
	})
	if err != nil {
		return nil, err
	}
	s.db = db
	return s, nil
}

func (s *Store) migrateSchema() error {
	cols, err := scanRows(s.db, "PRAGMA table_info("+quoteSQLiteIdent(tableCredentials)+")", func(r *sql.Rows) (string, bool, error) {
		var cid, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		err := r.Scan(&cid, &name, &typ, &notNull, &dflt, &pk)
		return name, true, err
	})
	if err != nil {
		return fmt.Errorf("检查 credentials 表结构失败：%w", err)
	}
	if len(cols) > 0 && !slices.Contains(cols, "clean_response") {
		if err := execTx(s.db, "凭据数据库迁移",
			`ALTER TABLE credentials ADD COLUMN clean_response INTEGER NOT NULL DEFAULT 0 CHECK (clean_response IN (0, 1))`,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) validateSchema() error {
	if err := validateSQLiteSchema(s.db, "凭据数据库", storeExpectedSchema, nil); err != nil {
		return err
	}
	if err := sqliteCheckIndex(s.db, tableCredentials, "", true, []string{"dummy"}, "credentials.dummy 缺少唯一约束"); err != nil {
		return err
	}
	type fkRow struct{ table, from, to, onDelete string }
	fks, err := scanRows(s.db, "PRAGMA foreign_key_list("+quoteSQLiteIdent(tableCredentialHosts)+")", func(r *sql.Rows) (fkRow, bool, error) {
		var id, seq int
		var fk fkRow
		var onUpdate, match string
		err := r.Scan(&id, &seq, &fk.table, &fk.from, &fk.to, &onUpdate, &fk.onDelete, &match)
		return fk, true, err
	})
	if err != nil {
		return fmt.Errorf("读取外键失败：%w", err)
	}
	if !slices.Contains(fks, fkRow{table: tableCredentials, from: "credential", to: "name", onDelete: "CASCADE"}) {
		return errors.New("credential_hosts 缺少指向 credentials(name) 的级联外键")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始结构校验事务失败：%w", err)
	}
	defer tx.Rollback()
	dummy, err := NewDummy()
	if err != nil {
		return err
	}
	checkName := "__vault_schema_check_" + dummy[len(DummyPrefix):len(DummyPrefix)+8]
	if _, err := tx.Exec(
		`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, clean_response, updated_at)
		 VALUES (?, '', ?, '[]', '[]', 2, 0, 0)`, checkName, dummy); err == nil {
		return errors.New("credentials.apply_to_http 缺少 CHECK 约束")
	}
	if _, err := tx.Exec(
		`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, clean_response, updated_at)
		 VALUES (?, '', ?, '[]', '[]', 0, 2, 0)`, checkName, dummy); err == nil {
		return errors.New("credentials.clean_response 缺少 CHECK 约束")
	}
	return nil
}

func decodeStringList(raw, field string) ([]string, error) {
	trimmed := bytes.TrimSpace([]byte(raw))
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, fmt.Errorf("%s 不是 JSON 数组", field)
	}
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		return nil, fmt.Errorf("%s 不是有效的 JSON 数组：%w", field, err)
	}
	list := make([]string, 0, len(items))
	for _, item := range items {
		t := bytes.TrimSpace(item)
		var value string
		if len(t) == 0 || t[0] != '"' || json.Unmarshal(t, &value) != nil {
			return nil, fmt.Errorf("%s 包含非字符串条目", field)
		}
		list = append(list, value)
	}
	return list, nil
}

func encodeStringList(list []string) (string, error) {
	if list == nil {
		list = []string{}
	}
	data, err := json.Marshal(list)
	return string(data), err
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func loadVersionTx(tx *sql.Tx) (int64, error) {
	type kv struct {
		key   string
		value int64
	}
	rows, err := scanRows(tx, `SELECT key, value FROM vault_meta`, func(r *sql.Rows) (kv, bool, error) {
		var item kv
		err := r.Scan(&item.key, &item.value)
		return item, true, err
	})
	if err != nil {
		return 0, fmt.Errorf("读取 vault_meta 失败：%w", err)
	}
	if len(rows) == 0 {
		return 0, errors.New("vault_meta 缺少 snapshot_version")
	}
	for i, row := range rows {
		if row.key != "snapshot_version" || i > 0 {
			return 0, fmt.Errorf("vault_meta 包含非预期的键 %q", row.key)
		}
		if row.value < 0 {
			return 0, errors.New("snapshot_version 不能为负")
		}
	}
	return rows[0].value, nil
}

func loadSnapshotTx(tx *sql.Tx) (*Snapshot, error) {
	version, err := loadVersionTx(tx)
	if err != nil {
		return nil, err
	}
	creds, err := scanRows(tx, `SELECT name, secret, dummy, path_prefixes, placements, apply_to_http, clean_response, updated_at
		FROM credentials ORDER BY name`, func(r *sql.Rows) (Credential, bool, error) {
		var (
			cred                Credential
			rawPaths, rawPlaces string
			apply, cleanResp    int64
			updated             int64
		)
		if err := r.Scan(&cred.Name, &cred.Secret, &cred.Dummy, &rawPaths, &rawPlaces, &apply, &cleanResp, &updated); err != nil {
			return Credential{}, false, fmt.Errorf("读取 credentials 失败：%w", err)
		}
		if apply != 0 && apply != 1 {
			return Credential{}, false, fmt.Errorf("凭据 %q 的 apply_to_http 不是 0 或 1", cred.Name)
		}
		if cleanResp != 0 && cleanResp != 1 {
			return Credential{}, false, fmt.Errorf("凭据 %q 的 clean_response 不是 0 或 1", cred.Name)
		}
		paths, err := decodeStringList(rawPaths, "path_prefixes")
		if err != nil {
			return Credential{}, false, fmt.Errorf("凭据 %q：%w", cred.Name, err)
		}
		placements, err := decodeStringList(rawPlaces, "placements")
		if err != nil {
			return Credential{}, false, fmt.Errorf("凭据 %q：%w", cred.Name, err)
		}
		cred.PathPrefixes, cred.Placements, cred.ApplyToHTTP, cred.CleanResponse = paths, placements, apply == 1, cleanResp == 1
		cred.UpdatedAt, cred.Hosts = time.Unix(updated, 0).UTC(), []string{}
		return cred, true, nil
	})
	if err != nil {
		return nil, err
	}
	type hostRow struct{ cred, suffix string }
	hrows, err := scanRows(tx, `SELECT credential, suffix FROM credential_hosts ORDER BY credential, suffix`, func(r *sql.Rows) (hostRow, bool, error) {
		var h hostRow
		err := r.Scan(&h.cred, &h.suffix)
		return h, true, err
	})
	if err != nil {
		return nil, fmt.Errorf("读取 credential_hosts 失败：%w", err)
	}
	hostsByCred := make(map[string][]string)
	for _, h := range hrows {
		hostsByCred[h.cred] = append(hostsByCred[h.cred], h.suffix)
	}
	for i := range creds {
		if hosts, ok := hostsByCred[creds[i].Name]; ok {
			creds[i].Hosts = hosts
			delete(hostsByCred, creds[i].Name)
		}
	}
	if len(hostsByCred) != 0 {
		return nil, errors.New("credential_hosts 包含不存在的凭据")
	}
	return NewSnapshot(version, creds)
}

func (s *Store) readTx(fn func(*sql.Tx) error) error {
	return s.withLocked("凭据数据库", func() error {
		tx, err := s.db.Begin()
		if err != nil {
			return fmt.Errorf("开始读取事务失败：%w", err)
		}
		defer tx.Rollback()
		if err := fn(tx); err != nil {
			return err
		}
		if err := tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
			return fmt.Errorf("结束读取事务失败：%w", err)
		}
		return nil
	})
}

func (s *Store) LoadSnapshot() (*Snapshot, error) {
	var snap *Snapshot
	err := s.readTx(func(tx *sql.Tx) (err error) { snap, err = loadSnapshotTx(tx); return err })
	return snap, err
}

func (s *Store) Version() (int64, error) {
	var version int64
	err := s.readTx(func(tx *sql.Tx) (err error) { version, err = loadVersionTx(tx); return err })
	return version, err
}

func (s *Store) Close() error { return s.sqliteHandle.close("凭据数据库") }

func (s *Store) mutateNamed(name string, apply func(tx *sql.Tx) error) (version int64, err error) {
	if !validNonControl(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	err = s.withLocked("凭据数据库", func() (txErr error) {
		tx, err := s.db.Begin()
		if err != nil {
			return fmt.Errorf("开始数据库事务失败：%w", err)
		}
		committed := false
		defer func() {
			if !committed {
				tx.Rollback()
				if herr := hardenSQLiteFiles(s.path, s.skipOwnerCheck); herr != nil {
					txErr = errors.Join(txErr, herr)
				}
			}
		}()
		if err := apply(tx); err != nil {
			return err
		}
		res, err := tx.Exec(`UPDATE vault_meta SET value = value + 1 WHERE key = 'snapshot_version'`)
		if err != nil {
			return fmt.Errorf("递增快照版本失败：%w", err)
		}
		if affected, err := res.RowsAffected(); err != nil {
			return fmt.Errorf("递增快照版本失败：%w", err)
		} else if affected != 1 {
			return errors.New("vault_meta 缺少 snapshot_version")
		}
		if err := tx.QueryRow(`SELECT value FROM vault_meta WHERE key = 'snapshot_version'`).Scan(&version); err != nil {
			return fmt.Errorf("读取快照版本失败：%w", err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("提交数据库事务失败：%w", err)
		}
		committed = true
		return hardenSQLiteFiles(s.path, s.skipOwnerCheck)
	})
	if err != nil {
		return 0, err
	}
	return version, nil
}

func normalizeCredentialFields(hosts, pathPrefixes, placements []string) ([]string, []string, []string, placementFlags, error) {
	normHosts, err := NormalizeHosts(hosts)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	normPaths, err := NormalizePathPrefixes(pathPrefixes)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	normPlaces, err := NormalizePlacements(placements)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	flags, err := compilePlacements(normPlaces)
	return normHosts, normPaths, normPlaces, flags, err
}

func insertCredentialHostsTx(tx *sql.Tx, name string, hosts []string) error {
	for _, suffix := range hosts {
		if _, err := tx.Exec(`INSERT INTO credential_hosts (credential, suffix) VALUES (?, ?)`, name, suffix); err != nil {
			return fmt.Errorf("写入凭据主机后缀失败：%w", err)
		}
	}
	return nil
}

func checkAffectedOne(res sql.Result, op, name string) error {
	affected, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("%s凭据失败：%w", op, err)
	}
	if affected != 1 {
		return fmt.Errorf("凭据 %q 不存在", name)
	}
	return nil
}

func (s *Store) Add(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP bool, now time.Time) (int64, error) {
	return s.AddWithOptions(name, secret, hosts, pathPrefixes, placements, applyToHTTP, false, now)
}

func (s *Store) AddWithOptions(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP, cleanResponse bool, now time.Time) (int64, error) {
	if !validNonControl(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	normHosts, normPaths, normPlaces, flags, err := normalizeCredentialFields(hosts, pathPrefixes, placements)
	if err != nil {
		return 0, err
	}
	if err := validateSecretForPlacements(secret, flags); err != nil {
		return 0, err
	}
	pathsJSON, err := encodeStringList(normPaths)
	if err != nil {
		return 0, err
	}
	placesJSON, err := encodeStringList(normPlaces)
	if err != nil {
		return 0, err
	}
	return s.mutateNamed(name, func(tx *sql.Tx) error {
		var existing int
		if err := tx.QueryRow(`SELECT 1 FROM credentials WHERE name = ?`, name).Scan(&existing); err == nil {
			return fmt.Errorf("凭据 %q 已存在", name)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("检查凭据名称失败：%w", err)
		}
		var dummy string
		for range 4 {
			candidate, err := NewDummy()
			if err != nil {
				return err
			}
			var dummyExists int
			if err := tx.QueryRow(`SELECT 1 FROM credentials WHERE dummy = ?`, candidate).Scan(&dummyExists); errors.Is(err, sql.ErrNoRows) {
				dummy = candidate
				break
			} else if err != nil {
				return fmt.Errorf("检查占位令牌失败：%w", err)
			}
		}
		if dummy == "" {
			return errors.New("无法生成唯一的占位令牌")
		}
		if _, err := tx.Exec(
			`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, clean_response, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			name, secret, dummy, pathsJSON, placesJSON, boolToInt(applyToHTTP), boolToInt(cleanResponse), now.Unix()); err != nil {
			return fmt.Errorf("写入凭据失败：%w", err)
		}
		return insertCredentialHostsTx(tx, name, normHosts)
	})
}

func (s *Store) Update(name string, hosts, pathPrefixes, placements []string, applyToHTTP bool, now time.Time) (int64, error) {
	return s.UpdateFields(name, &hosts, &pathPrefixes, &placements, &applyToHTTP, now)
}

func (s *Store) UpdateFields(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP *bool, now time.Time) (int64, error) {
	return s.UpdateFieldsWithOptions(name, hosts, pathPrefixes, placements, applyToHTTP, nil, now)
}

func (s *Store) UpdateFieldsWithOptions(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP, cleanResponse *bool, now time.Time) (int64, error) {
	if !validNonControl(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	var (
		normHosts           []string
		newPaths, newPlaces string
		newFlags            placementFlags
		err                 error
	)
	if hosts != nil {
		if normHosts, err = NormalizeHosts(*hosts); err != nil {
			return 0, err
		}
	}
	if pathPrefixes != nil {
		normPaths, err := NormalizePathPrefixes(*pathPrefixes)
		if err != nil {
			return 0, err
		}
		if newPaths, err = encodeStringList(normPaths); err != nil {
			return 0, err
		}
	}
	if placements != nil {
		normPlaces, err := NormalizePlacements(*placements)
		if err != nil {
			return 0, err
		}
		if newFlags, err = compilePlacements(normPlaces); err != nil {
			return 0, err
		}
		if newPlaces, err = encodeStringList(normPlaces); err != nil {
			return 0, err
		}
	}
	return s.mutateNamed(name, func(tx *sql.Tx) error {
		var secret, rawPaths, rawPlaces string
		var applyInt, cleanInt int
		if err := tx.QueryRow(
			`SELECT secret, path_prefixes, placements, apply_to_http, clean_response FROM credentials WHERE name = ?`, name,
		).Scan(&secret, &rawPaths, &rawPlaces, &applyInt, &cleanInt); errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("凭据 %q 不存在", name)
		} else if err != nil {
			return fmt.Errorf("读取凭据失败：%w", err)
		}
		if pathPrefixes != nil {
			rawPaths = newPaths
		}
		if placements != nil {
			if err := validateSecretForPlacements(secret, newFlags); err != nil {
				return err
			}
			rawPlaces = newPlaces
		}
		if applyToHTTP != nil {
			applyInt = boolToInt(*applyToHTTP)
		}
		if cleanResponse != nil {
			cleanInt = boolToInt(*cleanResponse)
		}
		res, err := tx.Exec(
			`UPDATE credentials SET path_prefixes = ?, placements = ?, apply_to_http = ?, clean_response = ?, updated_at = ? WHERE name = ?`,
			rawPaths, rawPlaces, applyInt, cleanInt, now.Unix(), name)
		if err != nil {
			return fmt.Errorf("更新凭据失败：%w", err)
		}
		if err := checkAffectedOne(res, "更新", name); err != nil {
			return err
		}
		if hosts != nil {
			if _, err := tx.Exec(`DELETE FROM credential_hosts WHERE credential = ?`, name); err != nil {
				return fmt.Errorf("更新凭据主机后缀失败：%w", err)
			}
			return insertCredentialHostsTx(tx, name, normHosts)
		}
		return nil
	})
}

func (s *Store) Rotate(name, secret string, now time.Time) (int64, error) {
	return s.mutateNamed(name, func(tx *sql.Tx) error {
		var rawPlacements string
		if err := tx.QueryRow(`SELECT placements FROM credentials WHERE name = ?`, name).Scan(&rawPlacements); errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("凭据 %q 不存在", name)
		} else if err != nil {
			return fmt.Errorf("读取凭据失败：%w", err)
		}
		placements, err := decodeStringList(rawPlacements, "placements")
		if err != nil {
			return fmt.Errorf("凭据 %q：%w", name, err)
		}
		normPlaces, err := NormalizePlacements(placements)
		if err != nil {
			return fmt.Errorf("凭据 %q 的替换位置不合法：%w", name, err)
		}
		flags, err := compilePlacements(normPlaces)
		if err != nil {
			return fmt.Errorf("凭据 %q 的替换位置不合法：%w", name, err)
		}
		if err := validateSecretForPlacements(secret, flags); err != nil {
			return err
		}
		res, err := tx.Exec(`UPDATE credentials SET secret = ?, updated_at = ? WHERE name = ?`, secret, now.Unix(), name)
		if err != nil {
			return fmt.Errorf("轮换凭据失败：%w", err)
		}
		return checkAffectedOne(res, "轮换", name)
	})
}

func (s *Store) Remove(name string) (int64, error) {
	return s.mutateNamed(name, func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM credentials WHERE name = ?`, name)
		if err != nil {
			return fmt.Errorf("删除凭据失败：%w", err)
		}
		return checkAffectedOne(res, "删除", name)
	})
}
