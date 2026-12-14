/**
 * Exemple de RAG branché sur MAR : un FAUX moteur de recherche (recouvrement de mots-clés) pour montrer le contrat.
 *
 * Le point important : LE RAG EST LE CERVEAU DE LA RECHERCHE. C'est lui qui décide quels passages remontent, avec l'algorithme
 * de votre choix (BM25, vecteurs, Qdrant, LlamaIndex...). MAR ne cherche rien : il vérifie que ce qui remonte est bien du
 * contenu qu'il a scellé, intact, et que le tout tient dans la fenêtre (`windowSize`).
 *
 * Pour que MAR puisse vérifier, chaque passage renvoyé porte sa référence { checkpointHash, index }. Un vrai RAG la stocke
 * à l'ingestion (par exemple comme charge utile d'un point Qdrant) et la renvoie telle quelle. Ici, pour rester court, l'exemple
 * relit le contenu scellé à chaque recherche (`sealedItems`, O(N)) : ne faites pas cela sur un gros historique.
 *
 * Utilisation :
 *   const mar = new MAROllama({ model: 'llama3.2', windowSize: 4000, rag: new ExampleKeywordRag() });
 *   MAR_APP_RAG=./plugins/example-rag.ts npm run app
 */
import { sealedItems, type ContextToken, type MARRagContext, type MAR_RAG_Interface } from '../src/index.js';

const words = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
const tokens = (s: string) => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);

export class ExampleKeywordRag implements MAR_RAG_Interface {
  async search(query: string, maxTokens: number, context?: MARRagContext): Promise<ContextToken[]> {
    if (!context) return []; // ce faux RAG n'a pas d'index propre : il lit le contenu scellé
    const q = words(query);
    const scored = context.tabs.flatMap((tab) => sealedItems(context.store, tab))
      .map((item, position) => ({ item, position, score: [...words(item.text)].filter((w) => q.has(w)).length }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.position - a.position); // meilleur score, puis le plus récent

    const out: ContextToken[] = [];
    let used = 0;
    for (const { item } of scored) {
      const t = tokens(item.text);
      if (used + t > maxTokens) continue;
      out.push({ text: item.text, role: item.role, ref: item.ref }); // la référence permet la vérification par MAR
      used += t;
    }
    return out;
  }
}

export default ExampleKeywordRag;
