// Déclaration minimale pour le paquet « diff », utilisé par src/mar-core.ts.
// Le paquet n'expose pas de types résolubles en NodeNext (version 8 comprise) :
// cette déclaration couvre exactement les deux fonctions que le noyau appelle.
declare module 'diff' {
  export function createPatch(
    fileName: string,
    oldStr: string,
    newStr: string,
    oldHeader?: string,
    newHeader?: string,
    options?: { context?: number },
  ): string;
  export function applyPatch(source: string, patch: string): string | false;
}
