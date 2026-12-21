package vault

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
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
  updated_at INTEGER NOT NULL
) STRICT`

	createCredentialHostsSQL = `CREATE TABLE credential_hosts (
  credential TEXT NOT NULL REFERENCES credentials(name) ON DELETE CASCADE,
  suffix TEXT NOT NULL,
  PRIMARY KEY (credential, suffix)
) STRICT`
)

var credentialPragmas = []string{
	"foreign_keys(1)",
	fmt.Sprintf("busy_timeout(%d)", sqliteBusyTimeout),
}

// StoreOptions controls file ownership validation when opening a database.
// By default the database and existing -wal/-shm files must be owned by
// root:root; rootless tests and --rootless mode set SkipOwnerCheck while the
// 0600 permission check stays enabled.
type StoreOptions struct {
	SkipOwnerCheck bool
}

// Store owns the credential SQLite database (VAULT_DESIGN 5.1). All mutations
// run in one transaction, increment snapshot_version and set updated_at.
type Store struct {
	mu             sync.Mutex
	db             *sql.DB
	path           string
	skipOwnerCheck bool
	closed         bool
}

// OpenStore opens or creates the credential database at path, validates its
// file permissions, table structure and every stored credential, and returns a
// ready store.
func OpenStore(path string, opts StoreOptions) (*Store, error) {
	if path == "" {
		return nil, errors.New("凭据数据库路径为空")
	}
	created, err := prepareSQLiteFiles(path, opts.SkipOwnerCheck)
	if err != nil {
		return nil, err
	}
	db, err := openSQLiteDB(path, credentialPragmas, opts.SkipOwnerCheck)
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, path: path, skipOwnerCheck: opts.SkipOwnerCheck}
	fail := func(err error) (*Store, error) {
		db.Close()
		return nil, err
	}
	if err := checkPragmaInt(db, "foreign_keys", 1); err != nil {
		return fail(err)
	}
	if err := checkPragmaInt(db, "busy_timeout", sqliteBusyTimeout); err != nil {
		return fail(err)
	}
	if created {
		if err := s.initializeSchema(); err != nil {
			return fail(err)
		}
	}
	if err := hardenSQLiteFiles(path, opts.SkipOwnerCheck); err != nil {
		return fail(err)
	}
	if err := s.validateSchema(); err != nil {
		return fail(err)
	}
	if _, err := s.LoadSnapshot(); err != nil {
		return fail(err)
	}
	if err := hardenSQLiteFiles(path, opts.SkipOwnerCheck); err != nil {
		return fail(err)
	}
	return s, nil
}

func checkPragmaInt(db *sql.DB, name string, want int) error {
	var got int
	if err := db.QueryRow("PRAGMA " + name).Scan(&got); err != nil {
		return fmt.Errorf("读取 PRAGMA %s 失败：%w", name, err)
	}
	if got != want {
		return fmt.Errorf("PRAGMA %s 为 %d，要求 %d", name, got, want)
	}
	return nil
}

func (s *Store) initializeSchema() error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开始数据库初始化事务失败：%w", err)
	}
	defer tx.Rollback()
	for _, stmt := range []string{createVaultMetaSQL, createCredentialsSQL, createCredentialHostsSQL} {
		if _, err := tx.Exec(stmt); err != nil {
			return fmt.Errorf("创建凭据数据库表失败：%w", err)
		}
	}
	if _, err := tx.Exec(`INSERT INTO vault_meta (key, value) VALUES ('snapshot_version', 0)`); err != nil {
		return fmt.Errorf("初始化快照版本失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("提交数据库初始化事务失败：%w", err)
	}
	return nil
}

func (s *Store) validateSchema() error {
	tables, err := sqliteMainTables(s.db)
	if err != nil {
		return fmt.Errorf("读取表结构失败：%w", err)
	}
	expectedTables := []string{tableVaultMeta, tableCredentials, tableCredentialHosts}
	if len(tables) != len(expectedTables) {
		return errors.New("凭据数据库包含非预期的表")
	}
	for _, name := range expectedTables {
		strict, ok := tables[name]
		if !ok {
			return fmt.Errorf("凭据数据库缺少表 %s", name)
		}
		if !strict {
			return fmt.Errorf("表 %s 不是 STRICT 表", name)
		}
	}
	if err := sqliteCheckNoViewsOrTriggers(s.db); err != nil {
		return fmt.Errorf("凭据数据库结构不合法：%w", err)
	}
	indexes, err := sqliteExplicitIndexes(s.db)
	if err != nil {
		return fmt.Errorf("读取索引失败：%w", err)
	}
	if len(indexes) != 0 {
		return errors.New("凭据数据库包含非预期的索引")
	}

	metaCols, err := sqliteTableInfo(s.db, tableVaultMeta)
	if err != nil {
		return fmt.Errorf("读取 %s 列失败：%w", tableVaultMeta, err)
	}
	if err := checkColumns(metaCols, []expectedColumn{
		{name: "key", typ: "TEXT", notNull: true, pk: 1},
		{name: "value", typ: "INTEGER", notNull: true},
	}); err != nil {
		return fmt.Errorf("表 vault_meta 的结构不合法：%w", err)
	}
	credCols, err := sqliteTableInfo(s.db, tableCredentials)
	if err != nil {
		return fmt.Errorf("读取 %s 列失败：%w", tableCredentials, err)
	}
	if err := checkColumns(credCols, []expectedColumn{
		{name: "name", typ: "TEXT", notNull: true, pk: 1},
		{name: "secret", typ: "TEXT", notNull: true},
		{name: "dummy", typ: "TEXT", notNull: true},
		{name: "path_prefixes", typ: "TEXT", notNull: true},
		{name: "placements", typ: "TEXT", notNull: true},
		{name: "apply_to_http", typ: "INTEGER", notNull: true, defaultVal: "0"},
		{name: "updated_at", typ: "INTEGER", notNull: true},
	}); err != nil {
		return fmt.Errorf("表 credentials 的结构不合法：%w", err)
	}
	hostCols, err := sqliteTableInfo(s.db, tableCredentialHosts)
	if err != nil {
		return fmt.Errorf("读取 %s 列失败：%w", tableCredentialHosts, err)
	}
	if err := checkColumns(hostCols, []expectedColumn{
		{name: "credential", typ: "TEXT", notNull: true, pk: 1},
		{name: "suffix", typ: "TEXT", notNull: true, pk: 2},
	}); err != nil {
		return fmt.Errorf("表 credential_hosts 的结构不合法：%w", err)
	}

	credIndexes, err := sqliteIndexList(s.db, tableCredentials)
	if err != nil {
		return fmt.Errorf("读取 credentials 索引失败：%w", err)
	}
	uniqueDummy := false
	for _, idx := range credIndexes {
		if !idx.unique || idx.partial {
			continue
		}
		cols, err := sqliteIndexColumns(s.db, idx.name)
		if err != nil {
			return fmt.Errorf("读取索引列失败：%w", err)
		}
		if len(cols) == 1 && cols[0] == "dummy" {
			uniqueDummy = true
			break
		}
	}
	if !uniqueDummy {
		return errors.New("credentials.dummy 缺少唯一约束")
	}

	fks, err := sqliteForeignKeys(s.db, tableCredentialHosts)
	if err != nil {
		return fmt.Errorf("读取外键失败：%w", err)
	}
	cascade := false
	for _, fk := range fks {
		if fk.table == tableCredentials && fk.from == "credential" && fk.to == "name" && fk.onDelete == "CASCADE" {
			cascade = true
			break
		}
	}
	if !cascade {
		return errors.New("credential_hosts 缺少指向 credentials(name) 的级联外键")
	}

	// Verify the CHECK constraint on apply_to_http by rejecting an invalid row.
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
	_, insertErr := tx.Exec(
		`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, updated_at)
		 VALUES (?, '', ?, '[]', '[]', 2, 0)`, checkName, dummy)
	if insertErr == nil {
		return errors.New("credentials.apply_to_http 缺少 CHECK 约束")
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
		if len(t) == 0 || t[0] != '"' {
			return nil, fmt.Errorf("%s 包含非字符串条目", field)
		}
		var value string
		if err := json.Unmarshal(t, &value); err != nil {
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
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func loadVersionTx(tx *sql.Tx) (int64, error) {
	rows, err := tx.Query(`SELECT key, value FROM vault_meta`)
	if err != nil {
		return 0, fmt.Errorf("读取 vault_meta 失败：%w", err)
	}
	defer rows.Close()
	var version int64
	seen := false
	for rows.Next() {
		var key string
		var value int64
		if err := rows.Scan(&key, &value); err != nil {
			return 0, fmt.Errorf("读取 vault_meta 失败：%w", err)
		}
		if key != "snapshot_version" || seen {
			return 0, fmt.Errorf("vault_meta 包含非预期的键 %q", key)
		}
		if value < 0 {
			return 0, errors.New("snapshot_version 不能为负")
		}
		version = value
		seen = true
	}
	if err := rows.Err(); err != nil {
		return 0, fmt.Errorf("读取 vault_meta 失败：%w", err)
	}
	if !seen {
		return 0, errors.New("vault_meta 缺少 snapshot_version")
	}
	return version, nil
}

func loadSnapshotTx(tx *sql.Tx) (*Snapshot, error) {
	version, err := loadVersionTx(tx)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(`SELECT name, secret, dummy, path_prefixes, placements, apply_to_http, updated_at
		FROM credentials ORDER BY name`)
	if err != nil {
		return nil, fmt.Errorf("读取 credentials 失败：%w", err)
	}
	type rawCredential struct {
		cred Credential
	}
	var rawList []rawCredential
	for rows.Next() {
		var (
			cred      Credential
			rawPaths  string
			rawPlaces string
			apply     int64
			updated   int64
		)
		if err := rows.Scan(&cred.Name, &cred.Secret, &cred.Dummy, &rawPaths, &rawPlaces, &apply, &updated); err != nil {
			rows.Close()
			return nil, fmt.Errorf("读取 credentials 失败：%w", err)
		}
		if apply != 0 && apply != 1 {
			rows.Close()
			return nil, fmt.Errorf("凭据 %q 的 apply_to_http 不是 0 或 1", cred.Name)
		}
		paths, err := decodeStringList(rawPaths, "path_prefixes")
		if err != nil {
			rows.Close()
			return nil, fmt.Errorf("凭据 %q：%w", cred.Name, err)
		}
		placements, err := decodeStringList(rawPlaces, "placements")
		if err != nil {
			rows.Close()
			return nil, fmt.Errorf("凭据 %q：%w", cred.Name, err)
		}
		cred.PathPrefixes = paths
		cred.Placements = placements
		cred.ApplyToHTTP = apply == 1
		cred.UpdatedAt = time.Unix(updated, 0).UTC()
		cred.Hosts = []string{}
		rawList = append(rawList, rawCredential{cred: cred})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("读取 credentials 失败：%w", err)
	}
	rows.Close()

	hostRows, err := tx.Query(`SELECT credential, suffix FROM credential_hosts ORDER BY credential, suffix`)
	if err != nil {
		return nil, fmt.Errorf("读取 credential_hosts 失败：%w", err)
	}
	defer hostRows.Close()
	hostsByCredential := make(map[string][]string)
	for hostRows.Next() {
		var credential, suffix string
		if err := hostRows.Scan(&credential, &suffix); err != nil {
			return nil, fmt.Errorf("读取 credential_hosts 失败：%w", err)
		}
		hostsByCredential[credential] = append(hostsByCredential[credential], suffix)
	}
	if err := hostRows.Err(); err != nil {
		return nil, fmt.Errorf("读取 credential_hosts 失败：%w", err)
	}
	creds := make([]Credential, 0, len(rawList))
	for _, item := range rawList {
		cred := item.cred
		if hosts, ok := hostsByCredential[cred.Name]; ok {
			cred.Hosts = hosts
			delete(hostsByCredential, cred.Name)
		}
		creds = append(creds, cred)
	}
	if len(hostsByCredential) != 0 {
		return nil, errors.New("credential_hosts 包含不存在的凭据")
	}
	return NewSnapshot(version, creds)
}

// LoadSnapshot reads the database in one read transaction and returns the
// compiled immutable snapshot (VAULT_DESIGN 5.2).
func (s *Store) LoadSnapshot() (*Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("凭据数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("开始读取事务失败：%w", err)
	}
	defer tx.Rollback()
	snap, err := loadSnapshotTx(tx)
	if err != nil {
		return nil, err
	}
	if err := tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
		return nil, fmt.Errorf("结束读取事务失败：%w", err)
	}
	return snap, nil
}

// Version returns the committed snapshot_version.
func (s *Store) Version() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errors.New("凭据数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("开始读取事务失败：%w", err)
	}
	defer tx.Rollback()
	return loadVersionTx(tx)
}

// Close closes the database connection.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if err := s.db.Close(); err != nil {
		return fmt.Errorf("关闭凭据数据库失败：%w", err)
	}
	if err := hardenSQLiteFiles(s.path, s.skipOwnerCheck); err != nil {
		return err
	}
	return nil
}

func (s *Store) mutate(apply func(tx *sql.Tx) error) (version int64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errors.New("凭据数据库已关闭")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("开始数据库事务失败：%w", err)
	}
	committed := false
	defer func() {
		if !committed {
			tx.Rollback()
			if herr := hardenSQLiteFiles(s.path, s.skipOwnerCheck); herr != nil {
				err = errors.Join(err, herr)
			}
		}
	}()
	if err := apply(tx); err != nil {
		return 0, err
	}
	res, err := tx.Exec(`UPDATE vault_meta SET value = value + 1 WHERE key = 'snapshot_version'`)
	if err != nil {
		return 0, fmt.Errorf("递增快照版本失败：%w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("递增快照版本失败：%w", err)
	}
	if affected != 1 {
		return 0, errors.New("vault_meta 缺少 snapshot_version")
	}
	if err := tx.QueryRow(`SELECT value FROM vault_meta WHERE key = 'snapshot_version'`).Scan(&version); err != nil {
		return 0, fmt.Errorf("读取快照版本失败：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("提交数据库事务失败：%w", err)
	}
	committed = true
	if err := hardenSQLiteFiles(s.path, s.skipOwnerCheck); err != nil {
		return 0, err
	}
	return version, nil
}

func normalizeCredentialFields(hosts, pathPrefixes, placements []string) ([]string, []string, []string, placementFlags, error) {
	normalizedHosts, err := NormalizeHosts(hosts)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	normalizedPaths, err := NormalizePathPrefixes(pathPrefixes)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	normalizedPlacements, err := NormalizePlacements(placements)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	flags, err := compilePlacements(normalizedPlacements)
	if err != nil {
		return nil, nil, nil, placementFlags{}, err
	}
	return normalizedHosts, normalizedPaths, normalizedPlacements, flags, nil
}

// Add inserts a new credential and generates its placeholder token with
// crypto/rand (VAULT_DESIGN 5.1). It returns the committed snapshot version.
func (s *Store) Add(name, secret string, hosts, pathPrefixes, placements []string, applyToHTTP bool, now time.Time) (int64, error) {
	if !validCredentialName(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	normalizedHosts, normalizedPaths, normalizedPlacements, flags, err := normalizeCredentialFields(hosts, pathPrefixes, placements)
	if err != nil {
		return 0, err
	}
	if err := validateSecretForPlacements(secret, flags); err != nil {
		return 0, err
	}
	pathsJSON, err := encodeStringList(normalizedPaths)
	if err != nil {
		return 0, err
	}
	placementsJSON, err := encodeStringList(normalizedPlacements)
	if err != nil {
		return 0, err
	}
	apply := 0
	if applyToHTTP {
		apply = 1
	}
	updatedAt := now.Unix()
	return s.mutate(func(tx *sql.Tx) error {
		var existing int
		err := tx.QueryRow(`SELECT 1 FROM credentials WHERE name = ?`, name).Scan(&existing)
		if err == nil {
			return fmt.Errorf("凭据 %q 已存在", name)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("检查凭据名称失败：%w", err)
		}
		var dummy string
		for attempt := 0; attempt < 4; attempt++ {
			candidate, err := NewDummy()
			if err != nil {
				return err
			}
			var dummyExists int
			err = tx.QueryRow(`SELECT 1 FROM credentials WHERE dummy = ?`, candidate).Scan(&dummyExists)
			if errors.Is(err, sql.ErrNoRows) {
				dummy = candidate
				break
			}
			if err != nil {
				return fmt.Errorf("检查占位令牌失败：%w", err)
			}
		}
		if dummy == "" {
			return errors.New("无法生成唯一的占位令牌")
		}
		if _, err := tx.Exec(
			`INSERT INTO credentials (name, secret, dummy, path_prefixes, placements, apply_to_http, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			name, secret, dummy, pathsJSON, placementsJSON, apply, updatedAt); err != nil {
			return fmt.Errorf("写入凭据失败：%w", err)
		}
		for _, suffix := range normalizedHosts {
			if _, err := tx.Exec(`INSERT INTO credential_hosts (credential, suffix) VALUES (?, ?)`, name, suffix); err != nil {
				return fmt.Errorf("写入凭据主机后缀失败：%w", err)
			}
		}
		return nil
	})
}

// Update replaces the host list, path prefix list, placement list and apply_to_http
// flag of an existing credential with the given final values (VAULT_DESIGN 5.3).
func (s *Store) Update(name string, hosts, pathPrefixes, placements []string, applyToHTTP bool, now time.Time) (int64, error) {
	if !validCredentialName(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	normalizedHosts, normalizedPaths, normalizedPlacements, flags, err := normalizeCredentialFields(hosts, pathPrefixes, placements)
	if err != nil {
		return 0, err
	}
	pathsJSON, err := encodeStringList(normalizedPaths)
	if err != nil {
		return 0, err
	}
	placementsJSON, err := encodeStringList(normalizedPlacements)
	if err != nil {
		return 0, err
	}
	apply := 0
	if applyToHTTP {
		apply = 1
	}
	updatedAt := now.Unix()
	return s.mutate(func(tx *sql.Tx) error {
		var secret string
		err := tx.QueryRow(`SELECT secret FROM credentials WHERE name = ?`, name).Scan(&secret)
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		if err != nil {
			return fmt.Errorf("读取凭据失败：%w", err)
		}
		if err := validateSecretForPlacements(secret, flags); err != nil {
			return err
		}
		res, err := tx.Exec(
			`UPDATE credentials SET path_prefixes = ?, placements = ?, apply_to_http = ?, updated_at = ? WHERE name = ?`,
			pathsJSON, placementsJSON, apply, updatedAt, name)
		if err != nil {
			return fmt.Errorf("更新凭据失败：%w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("更新凭据失败：%w", err)
		}
		if affected != 1 {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		if _, err := tx.Exec(`DELETE FROM credential_hosts WHERE credential = ?`, name); err != nil {
			return fmt.Errorf("更新凭据主机后缀失败：%w", err)
		}
		for _, suffix := range normalizedHosts {
			if _, err := tx.Exec(`INSERT INTO credential_hosts (credential, suffix) VALUES (?, ?)`, name, suffix); err != nil {
				return fmt.Errorf("写入凭据主机后缀失败：%w", err)
			}
		}
		return nil
	})
}

// UpdateFields atomically merges non-nil fields into the current credential
// inside a single SQLite transaction (VAULT_DESIGN 5.3).
func (s *Store) UpdateFields(name string, hosts, pathPrefixes, placements *[]string, applyToHTTP *bool, now time.Time) (int64, error) {
	if !validCredentialName(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	updatedAt := now.Unix()
	return s.mutate(func(tx *sql.Tx) error {
		var secret, rawPaths, rawPlacements string
		var applyInt int
		err := tx.QueryRow(
			`SELECT secret, path_prefixes, placements, apply_to_http FROM credentials WHERE name = ?`,
			name,
		).Scan(&secret, &rawPaths, &rawPlacements, &applyInt)
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		if err != nil {
			return fmt.Errorf("读取凭据失败：%w", err)
		}
		curPaths, err := decodeStringList(rawPaths, "path_prefixes")
		if err != nil {
			return fmt.Errorf("解析凭据路径前缀失败：%w", err)
		}
		curPlacements, err := decodeStringList(rawPlacements, "placements")
		if err != nil {
			return fmt.Errorf("解析凭据替换位置失败：%w", err)
		}
		curApply := applyInt != 0
		var curHosts []string
		if hosts == nil {
			rows, err := tx.Query(`SELECT suffix FROM credential_hosts WHERE credential = ? ORDER BY suffix`, name)
			if err != nil {
				return fmt.Errorf("读取凭据主机后缀失败：%w", err)
			}
			for rows.Next() {
				var suffix string
				if err := rows.Scan(&suffix); err != nil {
					_ = rows.Close()
					return fmt.Errorf("读取凭据主机后缀失败：%w", err)
				}
				curHosts = append(curHosts, suffix)
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				return fmt.Errorf("读取凭据主机后缀失败：%w", err)
			}
			_ = rows.Close()
		} else {
			curHosts = *hosts
		}
		if pathPrefixes != nil {
			curPaths = *pathPrefixes
		}
		if placements != nil {
			curPlacements = *placements
		}
		if applyToHTTP != nil {
			curApply = *applyToHTTP
		}
		normalizedHosts, normalizedPaths, normalizedPlacements, flags, err := normalizeCredentialFields(curHosts, curPaths, curPlacements)
		if err != nil {
			return err
		}
		if err := validateSecretForPlacements(secret, flags); err != nil {
			return err
		}
		pathsJSON, err := encodeStringList(normalizedPaths)
		if err != nil {
			return err
		}
		placementsJSON, err := encodeStringList(normalizedPlacements)
		if err != nil {
			return err
		}
		apply := 0
		if curApply {
			apply = 1
		}
		res, err := tx.Exec(
			`UPDATE credentials SET path_prefixes = ?, placements = ?, apply_to_http = ?, updated_at = ? WHERE name = ?`,
			pathsJSON, placementsJSON, apply, updatedAt, name)
		if err != nil {
			return fmt.Errorf("更新凭据失败：%w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("更新凭据失败：%w", err)
		}
		if affected != 1 {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		if hosts != nil {
			if _, err := tx.Exec(`DELETE FROM credential_hosts WHERE credential = ?`, name); err != nil {
				return fmt.Errorf("更新凭据主机后缀失败：%w", err)
			}
			for _, suffix := range normalizedHosts {
				if _, err := tx.Exec(`INSERT INTO credential_hosts (credential, suffix) VALUES (?, ?)`, name, suffix); err != nil {
					return fmt.Errorf("写入凭据主机后缀失败：%w", err)
				}
			}
		}
		return nil
	})
}

// Rotate replaces the real secret while keeping the placeholder token
// (VAULT_DESIGN 5.3, 9). It returns the committed snapshot version.
func (s *Store) Rotate(name, secret string, now time.Time) (int64, error) {
	if !validCredentialName(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	updatedAt := now.Unix()
	return s.mutate(func(tx *sql.Tx) error {
		var rawPlacements string
		err := tx.QueryRow(`SELECT placements FROM credentials WHERE name = ?`, name).Scan(&rawPlacements)
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		if err != nil {
			return fmt.Errorf("读取凭据失败：%w", err)
		}
		placements, err := decodeStringList(rawPlacements, "placements")
		if err != nil {
			return fmt.Errorf("凭据 %q：%w", name, err)
		}
		normalizedPlacements, err := NormalizePlacements(placements)
		if err != nil {
			return fmt.Errorf("凭据 %q 的替换位置不合法：%w", name, err)
		}
		flags, err := compilePlacements(normalizedPlacements)
		if err != nil {
			return fmt.Errorf("凭据 %q 的替换位置不合法：%w", name, err)
		}
		if err := validateSecretForPlacements(secret, flags); err != nil {
			return err
		}
		res, err := tx.Exec(`UPDATE credentials SET secret = ?, updated_at = ? WHERE name = ?`, secret, updatedAt, name)
		if err != nil {
			return fmt.Errorf("轮换凭据失败：%w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("轮换凭据失败：%w", err)
		}
		if affected != 1 {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		return nil
	})
}

// Remove deletes a credential and its host suffixes and increments the snapshot
// version. Later requests no longer replace the placeholder token.
func (s *Store) Remove(name string) (int64, error) {
	if !validCredentialName(name) {
		return 0, fmt.Errorf("凭据名称 %q 不合法", name)
	}
	return s.mutate(func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM credentials WHERE name = ?`, name)
		if err != nil {
			return fmt.Errorf("删除凭据失败：%w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("删除凭据失败：%w", err)
		}
		if affected != 1 {
			return fmt.Errorf("凭据 %q 不存在", name)
		}
		return nil
	})
}
