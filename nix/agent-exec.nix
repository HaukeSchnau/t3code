# The Linux workspace launcher behind isolated workspaces. The Release ships it
# and points T3CODE_EXECUTION_LAUNCHER at it (see flake.nix).
{
  pkgs,
  devenv,
  passt,
  nix,
  lib ? pkgs.lib,
}:
# The workspace adapter relies on 2.3.1's entry tasks and lock handling.
assert lib.assertMsg (devenv.version == "2.3.1") "agent-exec needs devenv 2.3.1";
let
  python = pkgs.python3.withPackages (p: [
    p.backports-zstd
    p.tomli-w
  ]);
  # TODO: Remove this patch when unionfs stops logging every directory entry by default.
  workspaceUnionfs = pkgs.unionfs-fuse.overrideAttrs (old: {
    patches = (old.patches or [ ]) ++ [ ./agent-exec-unionfs-quiet.patch ];
  });
  baseline = pkgs.buildEnv {
    name = "agent-environment-baseline";
    paths =
      with pkgs;
      [
        bashInteractive
        coreutils
        findutils
        gnugrep
        gnused
        gawk
        ripgrep
        fd
        jq
        git
        jujutsu
        cacert
        openssh
        curl
        file
        which
        util-linux
        gzip
        gnutar
        unzip
        python3
      ]
      ++ [
        devenv
        nix
      ];
  };
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "agent-exec";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ../native/agent-exec;
    fileset = lib.fileset.fileFilter (file: file.hasExt "py") ../native/agent-exec;
  };
  # Binary wrappers: the environment's /bin/sh and /bin/bash re-enter `agent-exec activate`, and
  # tools that follow a `#!/bin/sh` line (Vite+'s file tracking) refuse an interpreter that is a script.
  nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
  doCheck = true;
  nativeCheckInputs = [
    python
    pkgs.jujutsu
    pkgs.git
  ];
  checkPhase = "python3 -B -m unittest discover -p 'test_*.py'";
  installPhase = ''
    mkdir -p $out/lib $out/bin $out/libexec/agent-exec
    cp agent_exec.py capabilities.py capsules.py home_layer.py workspaces.py worlds.py project_files.py projects.py tool_environments.py devenv_environment.py $out/lib/
    launcher=(
      --set AGENT_EXEC_LAUNCHER $out/bin/agent-exec
      --set AGENT_EXEC_SHELLS $out/libexec/agent-exec
      --set AGENT_EXEC_BASE_PROFILE ${baseline}
      --set AGENT_EXEC_REAL_BASH ${pkgs.bashInteractive}/bin/bash
      --set AGENT_EXEC_DEVENV ${devenv}/bin/devenv
      --set AGENT_EXEC_BWRAP ${pkgs.bubblewrap}/bin/bwrap
    )
    # The shells leave PATH as their caller set it; activation chooses the project's tools.
    for shell in bash sh; do
      makeWrapper ${python}/bin/python3 $out/libexec/agent-exec/$shell \
        --add-flags "$out/lib/agent_exec.py activate -- $shell" "''${launcher[@]}"
    done
    makeWrapper ${python}/bin/python3 $out/bin/agent-exec \
      --add-flags $out/lib/agent_exec.py "''${launcher[@]}" \
      --prefix PATH : /run/wrappers/bin:${
        lib.makeBinPath [
          pkgs.bubblewrap
          pkgs.systemd
          pkgs.coreutils
          pkgs.util-linux
          # pasta gives each thread its own network; nft points its forwarded ports at loopback.
          passt
          pkgs.nftables
          pkgs.tini
          workspaceUnionfs
          pkgs.fuse3
        ]
      }
  '';
  doInstallCheck = true;
  # A shell whose caller cleared the environment, as Vite+ does for a cached task, runs as started.
  installCheckPhase = ''
    [[ "$(head -c4 $out/libexec/agent-exec/sh | tail -c3)" == ELF ]]
    [[ "$(env -i PATH=/caller/bin $out/libexec/agent-exec/sh -c 'echo "$PATH"')" == /caller/bin ]]
  '';
  meta = {
    mainProgram = "agent-exec";
    platforms = lib.platforms.linux;
  };
}
