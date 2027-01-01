# What devenv's flake imports as nixpkgs: the locked input of ./flake.nix, with our patch for the crate
# devenv-processes among the overrides that devenv's build takes from its package set.
args:
let
  inherit (builtins.fromJSON (builtins.readFile ../../flake.lock)) nodes;
  nixpkgs = builtins.fetchTree nodes.${nodes.devenv-nixpkgs.inputs.nixpkgs}.locked;
in
import nixpkgs (
  args
  // {
    overlays = (args.overlays or [ ]) ++ [
      (_: prev: {
        defaultCrateOverrides = prev.defaultCrateOverrides // {
          devenv-processes = _: { patches = [ ./pid-not-permitted.patch ]; };
        };
      })
    ];
  }
)
