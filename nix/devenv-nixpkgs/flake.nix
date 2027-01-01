# devenv's nixpkgs input, with a patch for one of devenv's own crates. See the devenv input in
# ../../flake.nix.
{
  # cachix/devenv-nixpkgs' nixpkgs revision for this devenv, without cachix's patches. When bumping
  # devenv, set it to nixpkgs-src in the flake.lock of the devenv-nixpkgs revision devenv locks. Apart
  # from our patch everything builds identically, so all other crates come from devenv's cache.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/c8f90650c15282fa8656a041bfbbd2403997a9a7";

  outputs = { nixpkgs, ... }: { inherit (nixpkgs) lib legacyPackages; };
}
