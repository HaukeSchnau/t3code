# Stateless read-only catalog daemon (catalogfs) and Collaborative Task Worlds CLI (world).
# Ships in both Linux and Darwin T3 Releases as bin/catalogfs and bin/world (fu-684d1cb6).
{
  pkgs,
  lib ? pkgs.lib,
}:
let
  src = lib.fileset.toSource {
    root = ../native/worlds;
    fileset = lib.fileset.unions [
      ../native/worlds/go.mod
      ../native/worlds/go.sum
      (lib.fileset.fileFilter (file: file.hasExt "go") ../native/worlds)
    ];
  };
  rev = builtins.substring 11 12 "${src}";
in
pkgs.buildGoModule {
  pname = "worlds";
  version = "0.1.0";
  inherit src;
  # Omit subPackages so checkPhase tests every package (including internal/*) while
  # buildPhase still installs only the two main binaries (catalogfs and world).
  ldflags = [
    "-X main.revision=${rev}"
    "-X worlds/internal/catalog.pinnedGit=${pkgs.git}/bin/git"
    "-X worlds/internal/taskworld.pinnedGit=${pkgs.git}/bin/git"
    "-X worlds/internal/taskworld.pinnedJJ=${pkgs.jujutsu}/bin/jj"
  ];
  vendorHash = "sha256-ruLa+ehKxWeJqjNXeRHb3AkS+x6WqC09Nz2hZdADo9g=";
  env.CGO_ENABLED = "0";
  __darwinAllowLocalNetworking = true;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  nativeCheckInputs = [
    pkgs.git
    pkgs.jujutsu
  ];
  preCheck = "export HOME=$TMPDIR";
  postInstall =
    let
      catalogBins = lib.makeBinPath [ pkgs.git ];
      worldBins = lib.makeBinPath [
        pkgs.git
        pkgs.jujutsu
        pkgs.openssh
      ];
      linuxFuse = lib.optionalString pkgs.stdenv.hostPlatform.isLinux "/run/wrappers/bin:${
        lib.makeBinPath [ pkgs.fuse3 ]
      }:";
    in
    ''
      wrapProgram $out/bin/catalogfs --prefix PATH : ${linuxFuse}${catalogBins}
      # Suffix PATH for world so `world enter` does not shadow a project's devenv or user PATH.
      wrapProgram $out/bin/world --suffix PATH : ${worldBins}
    '';
  meta = {
    mainProgram = "world";
    platforms = lib.platforms.unix;
  };
}
