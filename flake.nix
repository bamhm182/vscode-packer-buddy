{
  description = "Packer Buddy: a VS Code / code-server extension for watching Packer builds";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };
  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system: let
      pkgs = import nixpkgs { inherit system; };
      lib = pkgs.lib;
      manifest = lib.importJSON ./package.json;

      # Only what goes into the extension (and the lockfile to fetch its dependencies)
      src = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./package.json ./package-lock.json ./.vscodeignore ./README.md
          ./src ./bin ./media
        ];
      };

      # The .vsix to install with `code-server --install-extension`. Dependencies come straight
      # from package-lock.json (no hash to update when it changes); checks every script's syntax
      # on the way.
      vsix = pkgs.buildNpmPackage {
        pname = manifest.name;
        inherit (manifest) version;
        inherit src;
        npmDeps = pkgs.importNpmLock { npmRoot = src; };
        npmConfigHook = pkgs.importNpmLock.npmConfigHook;
        dontNpmBuild = true;

        buildPhase = ''
          runHook preBuild
          npm run check
          node bin/packer-buddy.js help > /dev/null
          npx vsce package --allow-missing-repository --skip-license \
            -o "${manifest.name}-${manifest.version}.vsix"
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          install -Dm644 "${manifest.name}-${manifest.version}.vsix" "$out/${manifest.name}-${manifest.version}.vsix"
          runHook postInstall
        '';
      };
    in {
      packages.default = vsix;
      checks.default = vsix;
      devShells.default = pkgs.mkShell {
        packages = [ pkgs.nodejs pkgs.jq pkgs.curl pkgs.git pkgs.openssh pkgs.git-filter-repo ];
      };
    });
}
