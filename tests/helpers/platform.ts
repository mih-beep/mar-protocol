import { IS_WIN } from '../../src/portable.js';

/**
 * Option `skip` des tests qui dépendent des permissions POSIX (mode 0600, chmod, lecture par d'autres utilisateurs).
 * Sous Windows, `mode` ne reflète pas ces bits : le test est ignoré (et non réussi à tort) avec sa raison affichée.
 */
export const POSIX_ONLY: string | false = IS_WIN ? 'permissions POSIX (mode, chmod) : sans objet sous Windows' : false;
