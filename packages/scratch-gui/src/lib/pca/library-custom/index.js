// PCA patch 14: our own artwork, drawn for the clubs, added to the sprite and
// costume libraries on a PCA page under the PCA Assets tag.
//
// The JSON files are generated, not edited by hand: the portal's
// `scripts/build_code_library_custom.py` checks each SVG in
// `storage/Code System/Custom Assets`, writes it as <md5>.svg for
// `flask code-sync-library`, and writes these entries.

import costumes from './costumes.json';
import sprites from './sprites.json';

const pcaLibraryCustom = {sprites, costumes, backdrops: [], sounds: []};

export default pcaLibraryCustom;
