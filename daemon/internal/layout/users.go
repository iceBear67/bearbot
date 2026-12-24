package layout

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"slices"
	"strconv"
	"syscall"
)

type User struct {
	Name     string
	UID, GID uint32
	Groups   []uint32
}

type Users struct {
	Rootless                 bool
	Root, Bearbot, Gateway   User
	Vault                    User
	VaultExists              bool
	UI                       User
	UIExists                 bool
	BearbotGroup, VaultGroup uint32
	UIGroup                  uint32
}

func inGroup(u User, gid uint32) bool { return u.GID == gid || slices.Contains(u.Groups, gid) }

func parseID(label, raw string) (uint32, error) {
	v, err := strconv.ParseUint(raw, 10, 32)
	if err != nil {
		return 0, fmt.Errorf("%s %q 无效：%w", label, raw, err)
	}
	return uint32(v), nil
}

func lookupGroupID(name string) (uint32, error) {
	g, err := user.LookupGroup(name)
	if err != nil {
		return 0, fmt.Errorf("找不到用户组 %s：%w", name, err)
	}
	return parseID("用户组 "+name+" 的 gid", g.Gid)
}

func lookupUser(name string) (User, error) {
	u, err := user.Lookup(name)
	if err != nil {
		return User{}, fmt.Errorf("找不到用户 %s：%w", name, err)
	}
	uid, err := parseID("用户 "+name+" 的 uid", u.Uid)
	if err != nil {
		return User{}, err
	}
	gid, err := parseID("用户 "+name+" 的 gid", u.Gid)
	if err != nil {
		return User{}, err
	}
	ids, err := u.GroupIds()
	if err != nil {
		return User{}, fmt.Errorf("无法取得用户 %s 的附加组：%w", name, err)
	}
	groups := make([]uint32, len(ids))
	for i, id := range ids {
		if groups[i], err = parseID("用户 "+name+" 的组 id", id); err != nil {
			return User{}, err
		}
	}
	return User{Name: name, UID: uid, GID: gid, Groups: groups}, nil
}

func LookupUsers(rootless bool) (*Users, error) {
	if rootless {
		cur, err := user.Current()
		if err != nil {
			return nil, fmt.Errorf("无法取得当前用户：%w", err)
		}
		rawGroups, err := os.Getgroups()
		if err != nil {
			return nil, fmt.Errorf("无法取得当前用户的附加组：%w", err)
		}
		groups := make([]uint32, len(rawGroups))
		for i, g := range rawGroups {
			groups[i] = uint32(g)
		}
		self := User{Name: cur.Username, UID: uint32(os.Getuid()), GID: uint32(os.Getgid()), Groups: groups}
		return &Users{Rootless: true, Root: self, Bearbot: self, Gateway: self, UI: self, UIExists: true, BearbotGroup: self.GID, UIGroup: self.GID}, nil
	}
	if os.Geteuid() != 0 {
		return nil, errors.New("bearbotd 必须以 root 身份运行；以普通用户在本地测试时使用 --rootless")
	}
	bearbot, err := lookupUser("bearbot")
	if err != nil {
		return nil, err
	}
	gw, err := lookupUser("bearbot-gw")
	if err != nil {
		return nil, err
	}
	bearbotGroup, err := lookupGroupID("bearbot")
	if err != nil {
		return nil, err
	}
	if !inGroup(gw, bearbotGroup) {
		return nil, errors.New("用户 bearbot-gw 不在用户组 bearbot 中（需要附加组 bearbot）")
	}
	vault, vaultGroup, vaultExists, err := lookupOptionalUserGroup("bearbot-vault")
	if err != nil {
		return nil, err
	}
	uiUser, uiGroup, uiExists, err := lookupOptionalUserGroup("bearbot-ui")
	if err != nil {
		return nil, err
	}
	return &Users{
		Root: User{Name: "root"}, Bearbot: bearbot, Gateway: gw, Vault: vault,
		VaultExists: vaultExists, UI: uiUser, UIExists: uiExists,
		BearbotGroup: bearbotGroup, VaultGroup: vaultGroup, UIGroup: uiGroup,
	}, nil
}

func lookupOptionalUserGroup(name string) (User, uint32, bool, error) {
	u, err := lookupUser(name)
	if err != nil {
		var unknown user.UnknownUserError
		if errors.As(err, &unknown) {
			return User{}, 0, false, nil
		}
		return User{}, 0, false, err
	}
	gid, err := lookupGroupID(name)
	if err != nil {
		return User{}, 0, false, err
	}
	return u, gid, true, nil
}

func (u *Users) ValidateVault() error {
	switch {
	case u.Rootless:
		return errors.New("凭据库（[vault] enabled = true）需要以 root 身份运行，--rootless 模式不支持")
	case !u.VaultExists:
		return errors.New("凭据库（[vault] enabled = true）需要 bearbot-vault 用户，但找不到该用户")
	case u.VaultGroup == 0:
		return errors.New("凭据库（[vault] enabled = true）需要用户组 bearbot-vault")
	case inGroup(u.Vault, u.BearbotGroup):
		return fmt.Errorf("用户 bearbot-vault 不能属于用户组 bearbot（gid %d）：凭据库要求 bearbot-vault 与 bearbot 用户组互不包含", u.BearbotGroup)
	case inGroup(u.Bearbot, u.VaultGroup):
		return fmt.Errorf("用户 bearbot 不能属于用户组 bearbot-vault（gid %d）：凭据库要求 bearbot-vault 与 bearbot 用户组互不包含", u.VaultGroup)
	}
	return nil
}

func (u *Users) ValidateUI() error {
	if u.Rootless {
		return nil
	}
	switch {
	case !u.UIExists:
		return errors.New("Web UI（[ui] enabled = true）需要 bearbot-ui 用户，但找不到该用户")
	case u.UIGroup == 0:
		return errors.New("Web UI（[ui] enabled = true）需要用户组 bearbot-ui")
	case inGroup(u.UI, u.BearbotGroup):
		return fmt.Errorf("用户 bearbot-ui 不能属于用户组 bearbot（gid %d）", u.BearbotGroup)
	case inGroup(u.Bearbot, u.UIGroup):
		return fmt.Errorf("用户 bearbot 不能属于用户组 bearbot-ui（gid %d）", u.UIGroup)
	case u.VaultExists && u.VaultGroup != 0 && inGroup(u.UI, u.VaultGroup):
		return fmt.Errorf("用户 bearbot-ui 不能属于用户组 bearbot-vault（gid %d）", u.VaultGroup)
	}
	return nil
}

func (u *Users) Credential(who User) *syscall.Credential {
	if u.Rootless {
		return nil
	}
	groups := slices.Clone(who.Groups)
	if who.Name == u.Bearbot.Name || (u.VaultExists && who.Name == u.Vault.Name) || (u.UIExists && who.Name == u.UI.Name) {
		groups = []uint32{}
	}
	return &syscall.Credential{Uid: who.UID, Gid: who.GID, Groups: groups}
}

func (u *Users) Chown(path string, who User) error { return u.ChownIDs(path, who.UID, who.GID) }

func (u *Users) FchownIDs(f *os.File, uid, gid uint32) error {
	if !u.Rootless {
		if err := f.Chown(int(uid), int(gid)); err != nil {
			return fmt.Errorf("修改 %s 的属主失败：%w", f.Name(), err)
		}
	}
	return nil
}

func (u *Users) ChownIDs(path string, uid, gid uint32) error {
	if !u.Rootless {
		if err := os.Lchown(path, int(uid), int(gid)); err != nil {
			return fmt.Errorf("修改 %s 的属主失败：%w", path, err)
		}
	}
	return nil
}
