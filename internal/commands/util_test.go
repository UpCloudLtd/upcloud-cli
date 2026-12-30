package commands_test

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/UpCloudLtd/upcloud-cli/v3/internal/commands"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestParseSSHKeys(t *testing.T) {
	type args struct {
		sshKeys []string
	}
	tests := []struct {
		name    string
		args    args
		want    []string
		wantErr assert.ErrorAssertionFunc
	}{
		{name: "string", args: struct{ sshKeys []string }{sshKeys: []string{`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMWq/xsiYPgA/HLsaWHcjAGnwU+pJy9BUmvIlMBpkdn2 noname`}}, want: []string{`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMWq/xsiYPgA/HLsaWHcjAGnwU+pJy9BUmvIlMBpkdn2 noname`}, wantErr: func(_ assert.TestingT, err error, _ ...any) bool {
			return err == nil
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := commands.ParseSSHKeys(tt.args.sshKeys)
			if !tt.wantErr(t, err, fmt.Sprintf("ParseSSHKeys(%v)", tt.args.sshKeys)) {
				return
			}
			assert.Equalf(t, tt.want, got, "ParseSSHKeys(%v)", tt.args.sshKeys)
		})
	}
}

func TestParseSSHKeys_FileWithBlankLinesAndComments(t *testing.T) {
	const (
		first  = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMWq/xsiYPgA/HLsaWHcjAGnwU+pJy9BUmvIlMBpkdn2 first"
		second = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMWq/xsiYPgA/HLsaWHcjAGnwU+pJy9BUmvIlMBpkdn2 second"
	)
	dir := t.TempDir()
	keys := filepath.Join(dir, "authorized_keys")
	require.NoError(t, os.WriteFile(keys, []byte("# laptop\n"+first+"\n\n  # desktop\n"+second+"\n\n"), 0o600))

	got, err := commands.ParseSSHKeys([]string{keys})
	require.NoError(t, err)
	assert.Equal(t, []string{first, second}, got)

	commentsOnly := filepath.Join(dir, "comments")
	require.NoError(t, os.WriteFile(commentsOnly, []byte("# no keys here\n"), 0o600))

	_, err = commands.ParseSSHKeys([]string{commentsOnly})
	assert.EqualError(t, err, "no ssh keys found in file "+commentsOnly)
}
