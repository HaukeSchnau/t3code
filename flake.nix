{
  description = "T3 Code development shell, package, and NixOS service";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # T3's jj support needs jj 0.46 or newer, which the main pin predates. Drop
    # this once `nixpkgs` is updated past it.
    nixpkgs-jj.url = "github:NixOS/nixpkgs/6510408d147d8c5e6d76043e899e9251756f6a75";
    # Node, pnpm and nixpkgs' pnpm fetcher come from here: the root package.json pins Node
    # exactly and pnpm 12, which the main pin predates. Drop once `nixpkgs` ships both.
    nixpkgs-node.url = "github:NixOS/nixpkgs/3ec636362e1816bc2f0888fa0fa2c69f1bc9e504";
    projects-sdk = {
      url = "github:HaukeSchnau/projects-sdk/v0.2.0";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # agent-exec runs devenv in isolated workspaces, where infra's Projects
    # devenv manager drives the same `.devenv` state through 2.3.1's private
    # daemon protocol. Keep this on infra's `devenv` revision.
    devenv = {
      url = "github:cachix/devenv/2418e1b43797c44de5166176622c8d8fa0149871";
      # Carries our patch for devenv's process manager. The folder is schnau/fleet's
      # packages/devenv-nixpkgs, with the same patch file, so both share one build.
      # Drop it once devenv takes a manager it may not signal as running.
      inputs.nixpkgs.follows = "devenv-nixpkgs";
    };
    devenv-nixpkgs.url = "path:./nix/devenv-nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-jj,
      nixpkgs-node,
      projects-sdk,
      devenv,
      ...
    }:
    let
      inherit (nixpkgs) lib;

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      forAllSystems = lib.genAttrs systems;

      packageJson = builtins.fromJSON (builtins.readFile ./apps/server/package.json);
      projectDescriptor = projects-sdk.lib.projectDefinition { modules = [ ./project.nix ]; };

      mkPkgs =
        system:
        import nixpkgs {
          inherit system;
          overlays = [ (_final: _prev: { inherit (nixpkgs-jj.legacyPackages.${system}) jujutsu; }) ];
        };

      mkNodeToolchain =
        system:
        let
          # fetchPnpmDeps builds a copy of Node's source. On macOS that copy inherits Node's sandbox
          # profile, and Nix refuses a build with a profile where `sandbox = true`.
          nodePkgs = nixpkgs-node.legacyPackages.${system}.extend (
            _final: prev: {
              srcOnly = attrs: (prev.srcOnly attrs).overrideAttrs { sandboxProfile = ""; };
            }
          );
        in
        {
          nodejs = nodePkgs.nodejs_26;
          pnpm = import ./nix/pnpm.nix nodePkgs;
          inherit (nodePkgs) fetchPnpmDeps pnpmConfigHook node-gyp;
        };

      mkT3CodePackageWith =
        {
          pkgs,
          # `web` and `server` of another package to use instead of building them.
          bundles ? null,
          pnpmDepsHashes ? {
            web = "sha256-3qoxU7Bi6TL7nT5v4ULlmXQ5TIR5MGJw+KvbUDbdCxA=";
            server = "sha256-OMgRWYhFox/+PsaHQYKtgUpdd7c8UKl0QzsT4C/mEww=";
            runtime = "sha256-OMgRWYhFox/+PsaHQYKtgUpdd7c8UKl0QzsT4C/mEww=";
          },
        }:
        let
          toolchain = mkNodeToolchain pkgs.stdenv.hostPlatform.system;
          inherit (toolchain) nodejs pnpm;

          manifestFiles = lib.fileset.unions [
            ./.pnpmfile.cjs
            ./package.json
            ./pnpm-deploy-lock.yaml
            ./pnpm-lock.yaml
            ./pnpm-workspace.yaml
            (lib.fileset.fileFilter (file: lib.hasSuffix ".patch" file.name) ./patches)
            ./apps/server/package.json
            ./apps/web/package.json
            # Upstream installs patched packages such as @pierre/words from vendored tarballs.
            (lib.fileset.fileFilter (file: lib.hasSuffix ".tgz" file.name) ./apps/web/deps)
            (lib.fileset.fileFilter (file: file.name == "package.json") ./packages)
          ];
          productionFiles =
            path:
            lib.fileset.fileFilter (
              file:
              file.type == "directory"
              || (
                file.name != "vitest.config.ts"
                && !lib.hasSuffix ".test.ts" file.name
                && !lib.hasSuffix ".test.tsx" file.name
              )
            ) path;
          # The web and server builds import every provider, secret-provider, source-control and
          # issue-tracker package except the test kits, and upstream keeps adding them.
          integrationPackages = lib.fileset.unions (
            map (name: productionFiles (./packages + "/${name}")) (
              lib.filter (
                name:
                (
                  lib.hasPrefix "provider-" name
                  || lib.hasPrefix "secret-provider-" name
                  || lib.hasPrefix "source-control-" name
                  || lib.hasPrefix "issue-tracker-" name
                )
                && !lib.hasSuffix "-testing" name
              ) (lib.attrNames (lib.filterAttrs (_: type: type == "directory") (builtins.readDir ./packages)))
            )
          );
          manifestSource = lib.fileset.toSource {
            root = ./.;
            fileset = manifestFiles;
          };
          webSource = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              manifestFiles
              ./tsconfig.base.json
              ./tsconfig.effect.json
              (productionFiles ./apps/web)
              (productionFiles ./packages/client-runtime)
              (productionFiles ./packages/contracts)
              (productionFiles ./packages/effect-acp)
              (productionFiles ./packages/shared)
              (productionFiles ./packages/terminal-ghostty)
              integrationPackages
              ./scripts/lib/public-config.ts
              ./scripts/lib/tagged-source-version.ts
              ./scripts/lib/third-party-licenses.ts
              ./third-party-licenses.config.json
              ./third-party-licenses
              ./apps/desktop/package.json
              ./apps/server/src/device/deviceToolVersions.json
              ./assets/prod/t3-black-web-apple-touch-180.png
              ./native/libghostty-vt/LICENSE
              ./apps/mobile/modules/t3-source-text/LICENSE
              ./apps/mobile/modules/t3-composer-editor/LICENSE
            ];
          };
          serverSource = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              manifestFiles
              ./tsconfig.base.json
              ./tsconfig.effect.json
              (productionFiles ./apps/server)
              (productionFiles ./packages/audio-cpp)
              (productionFiles ./packages/client-runtime)
              (productionFiles ./packages/contracts)
              (productionFiles ./packages/effect-acp)
              (productionFiles ./packages/effect-codex-app-server)
              (productionFiles ./packages/shared)
              (productionFiles ./packages/ssh)
              (productionFiles ./packages/tailscale)
              integrationPackages
              ./scripts/lib/cli-assets.ts
              ./scripts/lib/cli-external-packages.ts
              ./scripts/lib/compile-cache.ts
              ./scripts/lib/public-config.ts
              ./scripts/lib/tagged-source-version.ts
            ];
          };

          mkPnpmDeps =
            {
              pname,
              src,
              workspaces,
              hash,
              prePnpmInstall ? "",
            }:
            toolchain.fetchPnpmDeps {
              inherit
                pname
                src
                pnpm
                hash
                ;
              # pnpm checks registry metadata for every locked package. On a loaded
              # builder one request can exceed the 60-second default and fail the fetch.
              prePnpmInstall = ''
                export pnpm_config_fetch_timeout=300000
              ''
              + prePnpmInstall;
              # pnpm leaves an empty clone cache on macOS and not on Linux; with it, the store
              # archive and its fixed-output hash would differ per platform.
              postInstall = ''
                rm -rf "$storePath"/v11/dir-clone-cache
              '';
              version = packageJson.version;
              fetcherVersion = 4;
              pnpmWorkspaces = workspaces;
            };

          webPnpmDeps = mkPnpmDeps {
            pname = "t3code-web-deps";
            src = manifestSource;
            workspaces = [ "@t3tools/web..." ];
            hash = pnpmDepsHashes.web;
          };
          serverPnpmDeps = mkPnpmDeps {
            pname = "t3code-server-deps";
            src = manifestSource;
            workspaces = [ "t3..." ];
            hash = pnpmDepsHashes.server;
          };
          runtimePnpmDeps = mkPnpmDeps {
            pname = "t3code-runtime-deps";
            src = manifestSource;
            # The deploy injects the server's workspace dependencies, so their own dependencies
            # (shared's @noble/curves, for one) must be in the offline store too.
            workspaces = [ "t3..." ];
            prePnpmInstall = ''
              cp pnpm-deploy-lock.yaml pnpm-lock.yaml
              grep -q '^injectWorkspacePackages: true$' pnpm-workspace.yaml \
                || printf '\ninjectWorkspacePackages: true\n' >> pnpm-workspace.yaml
            '';
            hash = pnpmDepsHashes.runtime;
          };

          commonNativeBuildInputs = [
            nodejs
            toolchain.pnpmConfigHook
            pnpm
          ];
          commonEnv = {
            NODE_EXTRA_CA_CERTS = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
            SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
            pnpm_config_trust_lockfile = "true";
          };

          ownWeb = pkgs.stdenv.mkDerivation {
            pname = "t3code-web";
            version = packageJson.version;
            src = webSource;
            pnpmDeps = webPnpmDeps;
            pnpmWorkspaces = [ "@t3tools/web..." ];
            nativeBuildInputs = commonNativeBuildInputs;
            env = commonEnv // {
              T3CODE_WEB_SOURCEMAP = "false";
            };
            buildPhase = ''
              runHook preBuild
              pnpm --filter @t3tools/web build
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              cp -R apps/web/dist "$out"
              runHook postInstall
            '';
          };

          ownServer = pkgs.stdenv.mkDerivation {
            pname = "t3code-server";
            version = packageJson.version;
            src = serverSource;
            pnpmDeps = serverPnpmDeps;
            pnpmWorkspaces = [ "t3..." ];
            nativeBuildInputs = commonNativeBuildInputs;
            env = commonEnv // {
              T3CODE_SERVER_SOURCEMAP = "false";
            };
            buildPhase = ''
              runHook preBuild
              pnpm --filter t3 build:bundle
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp apps/server/package.json "$out/package.json"
              cp -R apps/server/dist "$out/dist"
              runHook postInstall
            '';
          };

          web = if bundles == null then ownWeb else bundles.web;
          server = if bundles == null then ownServer else bundles.server;

          runtimeDependencies = pkgs.stdenv.mkDerivation {
            pname = "t3code-runtime-dependencies";
            version = packageJson.version;
            src = manifestSource;
            pnpmDeps = runtimePnpmDeps;
            pnpmWorkspaces = [ "t3" ];
            nativeBuildInputs = [
              nodejs
              pnpm
              # pnpm 12 no longer bundles node-gyp, and the production deploy lacks the workspace's.
              toolchain.node-gyp
              pkgs.pkg-config
              pkgs.python3
              pkgs.sqlite
              pkgs.zstd
            ];
            buildInputs = [ nodejs ];
            env = commonEnv // {
              npm_config_nodedir = nodejs;
            };
            dontConfigure = true;
            dontBuild = true;
            installPhase = ''
              runHook preInstall
              export STORE_PATH="$(mktemp -d)"
              tar --zstd -xf "${runtimePnpmDeps}/pnpm-store.tar.zst" -C "$STORE_PATH"
              chmod -R +w "$STORE_PATH"
              if [ -f "$STORE_PATH/v11/index.db.sql" ]; then
                sqlite3 "$STORE_PATH/v11/index.db" < "$STORE_PATH/v11/index.db.sql"
                rm "$STORE_PATH/v11/index.db.sql"
              fi
              export pnpm_config_store_dir="$STORE_PATH"
              cp pnpm-deploy-lock.yaml pnpm-lock.yaml
              grep -q '^injectWorkspacePackages: true$' pnpm-workspace.yaml \
                || printf '\ninjectWorkspacePackages: true\n' >> pnpm-workspace.yaml
              mkdir -p apps/server/dist
              # pnpm stages a deploy in a folder beside its target. Beside $out that is the store itself,
              # which macOS's build sandbox keeps closed.
              deploy="$NIX_BUILD_TOP/deploy"
              pnpm_config_ignore_scripts=true pnpm --offline --frozen-lockfile --filter t3 --prod deploy "$deploy"
              npm_config_build_from_source=true pnpm --dir "$deploy" rebuild node-pty
              mv "$deploy" "$out"
              find "$out/node_modules" -type d -path "*/node-pty@*/node_modules/node-pty/prebuilds" -prune -exec rm -rf {} +
              find "$out/node_modules/.pnpm" -type f \
                -path "*/node-pty@*/node_modules/node-pty/build/*" \
                \( -name "*Makefile" -o -name "*.mk" -o -name config.gypi \) \
                -delete
              find "$out/node_modules/.pnpm" -type d \
                -path "*/node-pty@*/node_modules/node-pty/build/*" \
                -empty -delete
              rm -rf "$out/dist"
              runHook postInstall
            '';
          };

          runtimePath = lib.makeBinPath (
            [
              pkgs.bash
              pkgs.coreutils
              pkgs.curl
              pkgs.findutils
              pkgs.git
              pkgs.gnugrep
              pkgs.gnused
              pkgs.jujutsu
              pkgs.openssh
              pkgs.which
            ]
            ++ lib.optionals pkgs.stdenv.isLinux [
              # getfattr reads systemd-oomd's kill mark on agent scopes.
              pkgs.attr
              pkgs.procps
            ]
          );
        in
        pkgs.runCommand "t3code-${packageJson.version}"
          {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            passthru = {
              inherit web server runtimeDependencies;
              pnpmDeps = {
                web = web.pnpmDeps;
                server = server.pnpmDeps;
                runtime = runtimePnpmDeps;
              };
            };
            meta = {
              description = "Minimal web GUI for using coding agents like Codex and Claude";
              homepage = "https://github.com/pingdotgg/t3code";
              license = lib.licenses.mit;
              mainProgram = "t3";
              platforms = lib.platforms.unix;
            };
          }
          ''
            mkdir -p "$out/lib/t3code/dist" "$out/bin"
            cp ${server}/package.json "$out/lib/t3code/package.json"
            cp -R ${server}/dist/. "$out/lib/t3code/dist/"
            ln -s ${web} "$out/lib/t3code/dist/client"
            ln -s ${runtimeDependencies}/node_modules "$out/lib/t3code/node_modules"
            makeWrapper "${nodejs}/bin/node" "$out/bin/t3" \
              --add-flags "$out/lib/t3code/dist/bin.mjs" \
              --suffix PATH : "${runtimePath}" \
              --set-default NODE_ENV production
          '';

      mkT3CodePackage = pkgs: mkT3CodePackageWith { inherit pkgs; };

      # The web and server bundles are the same JavaScript on every system, so the flake's packages and
      # releases share one build of them (patches/nix-flake-packaging.md).
      bundles = mkT3CodePackage (mkPkgs "x86_64-linux");
      mkSharedPackage = pkgs: mkT3CodePackageWith { inherit pkgs bundles; };

      mkAgentExec =
        pkgs:
        pkgs.callPackage ./nix/agent-exec.nix {
          devenv = devenv.packages.${pkgs.stdenv.hostPlatform.system}.devenv;
          # A thread's ports reach the host at its own address (`-t ADDR/auto`) and agent-service adds
          # forwards at runtime (pesto), both from passt 2026_05_07. Drop once `nixpkgs` ships it.
          inherit (nixpkgs-node.legacyPackages.${pkgs.stdenv.hostPlatform.system}) passt;
          # Since 0.46, the baseline's jj colocates `jj workspace add` as a Git worktree with relative
          # paths, which turns on extensions.relativeworktrees. The main pin's libgit2 1.9.3 refuses
          # such a repo, and with it every `nix` call in a world that shares the mirror. Nix from
          # jj's pin links 1.9.7. Drop once `nixpkgs` is updated past it.
          inherit (nixpkgs-jj.legacyPackages.${pkgs.stdenv.hostPlatform.system}) nix;
        };

      mkWorldfs = pkgs: pkgs.callPackage ./nix/worldfs.nix { };
      mkWorlds = pkgs: pkgs.callPackage ./nix/worlds.nix { };

      mkProjectRelease =
        system:
        let
          pkgs = mkPkgs system;
          package = mkSharedPackage pkgs;
          inherit (pkgs.stdenv.hostPlatform) isLinux;
          agentExec = mkAgentExec pkgs;
          worldfs = mkWorldfs pkgs;
          worlds = mkWorlds pkgs;
          runtimeIdentity = ''
            export HOME CODEX_HOME T3CODE_HOME
            HOME="$(project-context parameter homeDirectory)"
            CODEX_HOME="$(project-context parameter codexHome)"
            T3CODE_HOME="$(project-context parameter t3Home)"
          '';
          webEnvironment = ''
            ${runtimeIdentity}
            export T3CODE_APNS_KEY_ID T3CODE_APNS_PRIVATE_KEY_FILE T3CODE_APNS_TEAM_ID
            T3CODE_APNS_KEY_ID="$(project-context parameter apnsKeyId)"
            T3CODE_APNS_PRIVATE_KEY_FILE="$(project-context secret-file apnsPrivateKey --required)"
            T3CODE_APNS_TEAM_ID="$(project-context parameter apnsTeamId)"
            # An unset parameter prints null; the server then counts its own threads.
            app_icon_badge="$(project-context parameter appIconBadge)"
            if [ "$app_icon_badge" != null ]; then export T3CODE_APP_ICON_BADGE="$app_icon_badge"; fi
            export T3CODE_OTLP_METRICS_URL T3CODE_OTLP_TRACES_URL T3CODE_OTLP_SERVICE_NAME
            T3CODE_OTLP_METRICS_URL="$(project-context parameter otlpMetricsUrl)"
            T3CODE_OTLP_TRACES_URL="$(project-context parameter otlpTracesUrl)"
            T3CODE_OTLP_SERVICE_NAME="$(project-context parameter otlpServiceName)"
          ''
          + lib.optionalString isLinux ''
            export T3CODE_EXECUTION_LAUNCHER="${lib.getExe agentExec}"
          '';
          webAction = pkgs.writeShellApplication {
            name = "t3code-release-web";
            text = ''
              ${webEnvironment}
              host="$(project-context endpoint web listen-host)"
              port="$(project-context endpoint web listen-port)"
              cd "$HOME"
              exec ${lib.getExe package} serve \
                --host "$host" \
                --port "$port" \
                --base-dir "$T3CODE_HOME" \
                "$HOME"
            '';
          };
          idleAction = pkgs.writeShellApplication {
            name = "t3code-release-idle";
            text = ''
              ${runtimeIdentity}
              # The deploy reports what this prints as the reason a release still waits. It names
              # when the host first put the release off, so T3 can restart at a tool boundary
              # once the release has waited too long (patches/release-lease.md).
              exec ${lib.getExe package} status idle --drain \
                --waiting-since "''${PROJECT_RELEASE_DEFERRED_SINCE:-}" \
                --base-dir "$T3CODE_HOME"
            '';
          };
        in
        projects-sdk.lib.projectRuntime.mkServiceRelease {
          inherit pkgs;
          descriptor = projectDescriptor;
          payloads = [
            package
            worlds
          ]
          ++ lib.optionals isLinux [
            agentExec
            worldfs
          ];
          actions = {
            web = webAction;
            idle = idleAction;
          };
        };

      projectReleases = forAllSystems mkProjectRelease;
    in
    {
      lib = {
        inherit mkT3CodePackage mkT3CodePackageWith;
        project = projectDescriptor;
      };

      packages = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
        in
        rec {
          t3code = mkSharedPackage pkgs;
          default = t3code;
          worlds = mkWorlds pkgs;
          projectRelease = projectReleases.${system}.package;
        }
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          agent-exec = mkAgentExec pkgs;
          worldfs = mkWorldfs pkgs;
        }
      );

      # Kept outside `packages` so `nix flake check` does not try to build deliberately
      # mismatched fixed-output derivations.
      legacyPackages = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
          package = mkT3CodePackageWith {
            inherit pkgs;
            pnpmDepsHashes = {
              web = lib.fakeHash;
              server = lib.fakeHash;
              runtime = lib.fakeHash;
            };
          };
        in
        {
          pnpmDepsForHashRefresh = package.pnpmDeps;
        }
      );

      apps = forAllSystems (system: {
        t3 = {
          type = "app";
          program = "${self.packages.${system}.t3code}/bin/t3";
          meta.description = "Run the T3 Code server CLI";
        };
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
          inherit (mkNodeToolchain system) nodejs pnpm;
          ciPackages = [
            nodejs
            pnpm
            pkgs.coreutils
            pkgs.findutils
            pkgs.gcc
            pkgs.git
            pkgs.gnumake
            pkgs.gnutar
            pkgs.gzip
            pkgs.just
            pkgs.jq
            pkgs.jujutsu
            pkgs.libsecret
            pkgs.pkg-config
            pkgs.python3
            pkgs.procps
            pkgs.rsync
            pkgs.util-linux
          ];
          ciShellHook = ''
            export npm_config_nodedir="${nodejs}"
            # Tests match English tool messages; Calder workers inherit the host's German locale.
            export LC_ALL=C.UTF-8
          ''
          # Playwright's downloaded browsers do not run on NixOS (apps/web/vitest.config.ts). nixpkgs-node's
          # build of the headless shell upstream tests with keeps browser behavior the same; keep its
          # playwright-driver version equal to the workspace's playwright.
          + lib.optionalString pkgs.stdenv.hostPlatform.isLinux (
            let
              browsers = nixpkgs-node.legacyPackages.${system}.playwright-driver.browsers.override {
                withChromium = false;
                withFirefox = false;
                withWebkit = false;
                withFfmpeg = false;
              };
            in
            ''
              export T3CODE_BROWSER_TEST_CHROMIUM="$(echo ${browsers}/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell)"
              # Upstream CI's DejaVu first, so generic families resolve the same on every Calder host.
              export T3CODE_BROWSER_TEST_FONTCONFIG="${
                pkgs.makeFontsConf {
                  fontDirectories = [
                    pkgs.dejavu_fonts
                    pkgs.noto-fonts-cjk-sans
                    pkgs.noto-fonts-color-emoji
                  ];
                }
              }"
            ''
          );
        in
        {
          default = pkgs.mkShell {
            packages = [
              nodejs
              pnpm
              pkgs.git
              pkgs.jujutsu
              pkgs.openssh
              pkgs.pkg-config
              pkgs.python3
            ];

            shellHook = ''
              export npm_config_nodedir="${nodejs}"
            '';
          };

          ci = pkgs.mkShellNoCC {
            packages = ciPackages;
            shellHook = ciShellHook;
          };

          # The Rust crates and the mobile native linters, apart from `ci` so the other checks'
          # workers don't fetch Rust and a JDK.
          ci-native = pkgs.mkShellNoCC {
            packages = ciPackages ++ [
              pkgs.cargo
              pkgs.rustc
              pkgs.rustfmt
              pkgs.swiftlint
              pkgs.ktlint
              pkgs.detekt
            ];
            shellHook = ciShellHook;
          };
        }
        # Packages the desktop app and opens it under Xvfb. npm's Electron is linked for FHS
        # distributions, so `desktop-fhs <command>` runs a command where it finds its libraries: the
        # packaging runs the packaged app too, for its compile cache.
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          ci-desktop = pkgs.mkShellNoCC {
            packages = ciPackages ++ [
              pkgs.cargo
              pkgs.rustc
              pkgs.imagemagick
              pkgs.xvfb-run
              (pkgs.buildFHSEnv (
                pkgs.appimageTools.defaultFhsEnvArgs
                // {
                  name = "desktop-fhs";
                  runScript = pkgs.writeShellScript "desktop-fhs-exec" ''exec "$@"'';
                }
              ))
            ];
            shellHook = ciShellHook;
          };
        }
      );

      checks = forAllSystems (
        system:
        let
          pkgs = mkPkgs system;
          release = projectReleases.${system};
        in
        {
          package = self.packages.${system}.default;
          projectReleaseInterface = release.checks.interface;
          projectReleaseGate =
            pkgs.runCommand "t3code-project-release-gate"
              {
                interface = release.checks.interface;
              }
              ''
                test -x ${release.package}/bin/project-release-runtime
                test -f ${release.package}/share/project/descriptor.json
                touch "$out"
              '';
        }
      );

      nixosModules.default =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.services.t3code;
        in
        {
          options.services.t3code = {
            enable = lib.mkEnableOption "the T3 Code server";

            package = lib.mkPackageOption self.packages.${pkgs.stdenv.hostPlatform.system} "t3code" {
              default = "default";
            };

            user = lib.mkOption {
              type = lib.types.str;
              default = "t3code";
              description = "User account that runs the T3 Code server.";
            };

            group = lib.mkOption {
              type = lib.types.str;
              default = "t3code";
              description = "Group account that runs the T3 Code server.";
            };

            createUser = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Whether to create the configured service user and group.";
            };

            baseDir = lib.mkOption {
              type = lib.types.path;
              default = "/var/lib/t3code";
              description = "Persistent T3CODE_HOME directory.";
            };

            createBaseDir = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Whether to create the persistent T3CODE_HOME directory with tmpfiles.";
            };

            cwd = lib.mkOption {
              type = lib.types.path;
              default = "/var/lib/t3code/projects/default";
              description = "Default working directory for provider sessions.";
            };

            createCwd = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = "Whether to create the default working directory with tmpfiles.";
            };

            host = lib.mkOption {
              type = lib.types.str;
              default = "127.0.0.1";
              description = "Host/interface for the HTTP and WebSocket server.";
            };

            port = lib.mkOption {
              type = lib.types.port;
              default = 3773;
              description = "Port for the HTTP and WebSocket server.";
            };

            openFirewall = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "Open the configured TCP port in the NixOS firewall.";
            };

            environment = lib.mkOption {
              type = lib.types.attrsOf lib.types.str;
              default = { };
              description = "Additional environment variables for the service.";
            };

            providerPackages = lib.mkOption {
              type = lib.types.listOf lib.types.package;
              default = [ ];
              example = lib.literalExpression "[ pkgs.codex pkgs.claude-code ]";
              description = "Additional agent/provider CLI packages made available on PATH.";
            };

            extraArgs = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              description = "Extra arguments passed to `t3 serve` before the cwd argument.";
            };
          };

          config = lib.mkIf cfg.enable {
            users.groups = lib.mkIf cfg.createUser {
              ${cfg.group} = { };
            };

            users.users = lib.mkIf cfg.createUser {
              ${cfg.user} = {
                isSystemUser = true;
                group = cfg.group;
                home = toString cfg.baseDir;
                createHome = true;
              };
            };

            systemd.tmpfiles.rules =
              lib.optionals cfg.createBaseDir [
                "d ${toString cfg.baseDir} 0750 ${cfg.user} ${cfg.group} -"
              ]
              ++ lib.optionals cfg.createCwd [
                "d ${toString cfg.cwd} 0750 ${cfg.user} ${cfg.group} -"
              ];

            systemd.services.t3code = {
              description = "T3 Code server";
              documentation = [ "https://github.com/pingdotgg/t3code" ];
              wantedBy = [ "multi-user.target" ];
              wants = [ "network-online.target" ];
              after = [ "network-online.target" ];

              path = [
                cfg.package
                pkgs.git
                nixpkgs-jj.legacyPackages.${pkgs.stdenv.hostPlatform.system}.jujutsu
                pkgs.openssh
              ]
              ++ cfg.providerPackages;

              environment = {
                T3CODE_HOME = toString cfg.baseDir;
                T3CODE_HOST = cfg.host;
                T3CODE_PORT = toString cfg.port;
                T3CODE_NO_BROWSER = "1";
              }
              // cfg.environment;

              serviceConfig = {
                Type = "simple";
                User = cfg.user;
                Group = cfg.group;
                WorkingDirectory = toString cfg.cwd;
                ExecStart = lib.escapeShellArgs (
                  [
                    "${cfg.package}/bin/t3"
                    "serve"
                    "--host"
                    cfg.host
                    "--port"
                    (toString cfg.port)
                    "--base-dir"
                    (toString cfg.baseDir)
                  ]
                  ++ cfg.extraArgs
                  ++ [ (toString cfg.cwd) ]
                );
                Restart = "on-failure";
                RestartSec = "5s";
                StateDirectory = "t3code";
                StateDirectoryMode = "0750";
                UMask = "0077";
              };
            };

            networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];
          };
        };
    };
}
