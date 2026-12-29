{
  lib,
  appimageTools,
  bubblewrap,
  coreutils,
  desktop-file-utils,
  fetchurl,
  nix,
  util-linux,
  writeShellApplication,
  writeShellScript,
}:

let
  storeView = "/.pi-square-store";
  sandbox = writeShellApplication {
    name = "pi-square-sandbox-store";
    runtimeInputs = [
      bubblewrap
      coreutils
      nix
      util-linux
    ];
    text = builtins.readFile ./sandbox.sh;
  };
in
appimageTools.wrapType2 (finalAttrs: {
  pname = "pi-square";
  version = "0.6.38";

  src = fetchurl {
    url = "https://github.com/pi-square-lab/pi-square/releases/download/v${finalAttrs.version}/pi-square-${finalAttrs.version}.AppImage";
    hash = "sha256-J55CbQhueI6Lc77/BhZ9hn0nf30zWGDW2qGD3uBlqcw=";
  };

  # AppRun uses unshare to detect whether the Chromium sandbox can run.
  extraPkgs = pkgs: [ pkgs.util-linux ];
  extraBwrapArgs = [
    "--dir"
    storeView
  ];
  extraPreBwrapCmds =
    let
      bwrap = writeShellScript "pi-square-bwrap" ''
        exec ${util-linux}/bin/unshare --map-current-user --mount --keep-caps \
          ${lib.getExe sandbox} ${finalAttrs.finalPackage.fhsenv} ${storeView} "$@"
      '';
    in
    ''
      # Nix manages updates for this installation.
      unset APPIMAGE
      export PI_SQUARE_LINUX_BWRAP_PATH="''${PI_SQUARE_LINUX_BWRAP_PATH-${bwrap}}"
    '';

  nativeBuildInputs = [ desktop-file-utils ];

  extraInstallCommands = ''
    cp ${finalAttrs.contents}/*.desktop pi-square.desktop
    desktop-file-install --dir="$out/share/applications" \
      --set-key=Exec --set-value="$out/bin/pi-square %U" \
      --set-key=StartupWMClass --set-value=pi-square \
      --remove-key=X-AppImage-Version pi-square.desktop
    cp -r ${finalAttrs.contents}/usr/share/icons "$out/share/"
    install -Dm444 -t "$out/share/mime/packages" ${finalAttrs.contents}/usr/share/mime/packages/pi-square.xml
  '';

  meta = {
    description = "pi-square AI agent desktop application";
    homepage = "https://tengen.dev";
    platforms = [ "x86_64-linux" ];
    license = lib.licenses.asl20;
  };
})
