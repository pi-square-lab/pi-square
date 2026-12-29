package config

import (
	"fmt"
	"os"
	"syscall"
)

func storageIdentity(f *os.File) (string, string, bool, error) {
	var info syscall.ByHandleFileInformation
	err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info)
	return fmt.Sprint(info.VolumeSerialNumber), fmt.Sprint(uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)), info.NumberOfLinks == 1, err
}
