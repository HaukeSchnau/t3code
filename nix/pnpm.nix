# pnpm 12 is a Rust program. nixpkgs lags the release the root `packageManager` pins, and its
# source build cannot build newer releases, so this installs that release's published binary.
pkgs:
let
  version = "12.26.0";
  platforms = {
    aarch64-linux = {
      name = "linux-arm64";
      hash = "sha256-fwd3lUwCJvFoecBaHU477BZN6aOGE90DiTUXdoqO7Sg=";
    };
    x86_64-linux = {
      name = "linux-x64";
      hash = "sha256-Zy9oQsxn8hQbHUUvRW2NyyYtCR5Gca+qPGEmZ4BuVM4=";
    };
    aarch64-darwin = {
      name = "darwin-arm64";
      hash = "sha256-5M85mVHWFm6YQ79QwHqROcW1968CPfzxgbaJgJwPjDo=";
    };
    x86_64-darwin = {
      name = "darwin-x64";
      hash = "sha256-Eg7A4D4MaP0gLvS1tWDxaVvsKbN3VCtjdZO+5HcO9Vg=";
    };
  };
  platform = platforms.${pkgs.stdenv.hostPlatform.system};
in
pkgs.stdenv.mkDerivation {
  pname = "pnpm";
  inherit version;
  src = pkgs.fetchurl {
    url = "https://registry.npmjs.org/@pnpm/exe.${platform.name}/-/exe.${platform.name}-${version}.tgz";
    inherit (platform) hash;
  };
  nativeBuildInputs = [
    pkgs.makeWrapper
  ]
  ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.autoPatchelfHook;
  buildInputs = pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.stdenv.cc.cc.lib;
  installPhase = ''
    runHook preInstall
    install -Dm755 pnpm "$out/bin/pnpm"
    ln -s pnpm "$out/bin/pn"
    makeWrapper "$out/bin/pnpm" "$out/bin/pnpx" --add-flags dlx
    runHook postInstall
  '';
  # nixpkgs' fetchPnpmDeps runs its store helpers with this Node.
  passthru.nodejs-slim = pkgs.nodejs-slim_26;
  meta.mainProgram = "pnpm";
}
