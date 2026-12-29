{
  description = "pi-square desktop for NixOS";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      pi-square = pkgs.callPackage ./apps/desktop/nix/package.nix { };
    in
    {
      packages.${system} = {
        inherit pi-square;
        default = pi-square;
      };

      checks.${system}.sandbox = pkgs.callPackage ./apps/desktop/nix/sandbox-test.nix { inherit pi-square; };
    };
}
