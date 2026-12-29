package config

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const (
	defaultPiSquareConfigDirName = ".pi-square"
	bootstrapPointerFileName     = "home-pointer.json"
	ownerFile                    = ".pi-square-owner.json"
)

var retired = regexp.MustCompile(`(?i)^\.?tengen2?(data)?([._-]|$)`)
var shortAlias = regexp.MustCompile(`~[0-9]+(\.|$)`)
var ownerID = regexp.MustCompile(`(?i)^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)
var errStorage = errors.New("invalid pi-square storage path or ownership")

func validSegment(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "\\/:\x00") && !strings.HasSuffix(name, ".") && !strings.HasSuffix(name, " ") && !retired.MatchString(name) && !(runtime.GOOS == "windows" && shortAlias.MatchString(name))
}

// 先做纯词法校验，不能通过 EvalSymlinks 或 Stat 跟随旧目录后再判断。
func cleanStoragePath(path string) (string, error) {
	volume := filepath.VolumeName(path)
	if !filepath.IsAbs(path) || (runtime.GOOS == "windows" && (len(volume) != 2 || volume[1] != ':')) {
		return "", errStorage
	}
	parts := strings.FieldsFunc(path[len(volume):], func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) == 0 || runtime.GOOS != "windows" && strings.Contains(path, "\\") {
		return "", errStorage
	}
	for _, part := range parts {
		if !validSegment(part) {
			return "", errStorage
		}
	}
	return filepath.Clean(path), nil
}

func checkedOpen(path string, dir bool) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if before.IsDir() != dir || !dir && !before.Mode().IsRegular() {
		return nil, errStorage
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	current, err := f.Stat()
	if err != nil || !os.SameFile(before, current) {
		f.Close()
		return nil, errStorage
	}
	if !dir {
		if _, _, single, err := storageIdentity(f); err != nil || !single {
			f.Close()
			return nil, errStorage
		}
	}
	return f, nil
}

func checkPath(path string, dir, create bool) error {
	clean, err := cleanStoragePath(path)
	if err != nil {
		return err
	}
	current := filepath.VolumeName(clean) + string(filepath.Separator)
	for _, seg := range strings.Split(clean[len(current):], string(filepath.Separator)) {
		current = filepath.Join(current, seg)
		if current == clean && !dir {
			file, err := checkedOpen(current, false)
			if os.IsNotExist(err) {
				return nil
			}
			if err != nil {
				return err
			}
			return file.Close()
		}
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if !create {
				return nil
			}
			if err = os.Mkdir(current, 0700); err != nil && !os.IsExist(err) {
				return err
			}
			info, err = os.Lstat(current)
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return errStorage
		}
	}
	return nil
}

// ValidatePath confines gateway state to the selected product root. No probing of rejected targets.
func ValidatePath(root, path string, dir bool) error {
	clean, err := cleanStoragePath(path)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(root, clean)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return errStorage
	}
	return checkPath(clean, dir, false)
}

func readDocument(path string) (map[string]any, error) {
	f, err := checkedOpen(path, false)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil {
		return nil, err
	}
	var value map[string]any
	if len(data) > 1<<20 || json.Unmarshal(data, &value) != nil || value == nil {
		return nil, errStorage
	}
	return value, nil
}

// 仅默认或显式指定的空用户根可首次登记，指针绝不签发新权限。
func storageRoot(path, kind string, create, optional bool) (string, error) {
	if err := checkPath(path, true, create); err != nil {
		return "", err
	}
	root, err := checkedOpen(path, true)
	if optional && os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer root.Close()
	dev, ino, _, err := storageIdentity(root)
	if err != nil {
		return "", err
	}
	marker := filepath.Join(path, ownerFile)
	owner, err := readDocument(marker)
	if os.IsNotExist(err) && (create || optional) {
		if _, err := root.Readdirnames(1); err != io.EOF {
			return "", errStorage
		}
		if optional {
			return "", nil
		}
		var b [16]byte
		if _, err := rand.Read(b[:]); err != nil {
			return "", err
		}
		b[6] = b[6]&15 | 64
		b[8] = b[8]&63 | 128
		id := fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
		f, err := os.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return "", err
		}
		err = json.NewEncoder(f).Encode(map[string]any{"schemaVersion": 1, "product": "pi-square", "root": path, "kind": kind, "id": id, "dev": dev, "ino": ino})
		if err == nil {
			err = f.Sync()
		}
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return "", err
		}
		return storageRoot(path, kind, false, false)
	}
	if err != nil {
		return "", err
	}
	id, _ := owner["id"].(string)
	stored, _ := owner["root"].(string)
	normalized, err := cleanStoragePath(stored)
	rel, relErr := filepath.Rel(path, normalized)
	if err != nil || relErr != nil || rel != "." || owner["schemaVersion"] != float64(1) || owner["product"] != "pi-square" || owner["kind"] != kind || owner["dev"] != dev || owner["ino"] != ino || !ownerID.MatchString(id) {
		return "", errStorage
	}
	return id, nil
}

func expandRoot(value, home string) string {
	if strings.HasPrefix(value, "~/") || strings.HasPrefix(value, `~\`) {
		return home + string(filepath.Separator) + value[2:]
	}
	return value
}

func resolveBootstrapPointerHome(home string) (string, error) {
	dir := strings.TrimSpace(os.Getenv("PI_SQUARE_BOOTSTRAP_CONFIG_DIR"))
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			if runtime.GOOS != "windows" {
				return "", err
			}
			base = filepath.Join(home, "AppData", "Roaming")
		}
		dir = base + string(filepath.Separator) + "pi-square"
	}
	dir, err := cleanStoragePath(expandRoot(dir, home))
	if err != nil {
		return "", err
	}
	id, err := storageRoot(dir, "bootstrap", false, true)
	if err != nil || id == "" {
		return "", err
	}
	p, err := readDocument(filepath.Join(dir, bootstrapPointerFileName))
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	updated, _ := p["updatedAt"].(string)
	if p["schemaVersion"] != float64(2) || p["product"] != "pi-square" || p["bootstrapId"] != id || updated == "" || updated != strings.TrimSpace(updated) {
		return "", errStorage
	}
	for _, k := range []string{"legacyCleanupItems", "legacyUserDataDir", "tengenHome"} {
		if _, found := p[k]; found {
			return "", errStorage
		}
	}
	if v, found := p["updateDirsFollowHome"]; found {
		if _, ok := v.(bool); !ok {
			return "", errStorage
		}
	}
	var selected string
	for _, spec := range [][3]string{{"piSquareHome", "homeId", "home"}, {"updateCacheDir", "cacheId", "update-cache"}, {"updateStoreRoot", "storeId", "update-store"}} {
		v, hasPath := p[spec[0]]
		expected, hasID := p[spec[1]]
		if !hasPath && !hasID {
			continue
		}
		target, _ := v.(string)
		clean, err := cleanStoragePath(target)
		if err != nil || target != strings.TrimSpace(target) || !hasID {
			return "", errStorage
		}
		actual, err := storageRoot(clean, spec[2], false, false)
		if err != nil || actual != expected {
			return "", errStorage
		}
		if spec[2] == "home" {
			selected = clean
		}
	}
	return selected, nil
}

func resolvePiSquareHome() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	path := strings.TrimSpace(os.Getenv("PI_SQUARE_HOME"))
	if path == "" {
		name := strings.TrimSpace(os.Getenv("PI_SQUARE_CONFIG_DIR"))
		if name == "" {
			target, err := resolveBootstrapPointerHome(home)
			if err != nil || target != "" {
				return target, err
			}
			name = defaultPiSquareConfigDirName
		}
		if !validSegment(name) {
			return "", errStorage
		}
		path = home + string(filepath.Separator) + name
	}
	path, err = cleanStoragePath(expandRoot(path, home))
	if err != nil {
		return "", err
	}
	if _, err = storageRoot(path, "home", true, false); err != nil {
		return "", err
	}
	return path, nil
}

// GatewayRoot validates the pi-square home before exposing any device or session path.
func GatewayRoot() (string, error) {
	home, err := resolvePiSquareHome()
	if err != nil {
		return "", err
	}
	root := filepath.Join(home, "im-gateway")
	return root, ValidatePath(home, root, true)
}
