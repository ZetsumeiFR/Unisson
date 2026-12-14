/ulw-plan Planifie la construction complète d'**Unisson**, une app de « jam » musical multi-providers, dans ce monorepo (`D:/Perso/unisson`).

## Produit

Un utilisateur crée un jam et invite d'autres personnes par lien. Chaque participant se connecte avec SON compte de streaming et écoute sur SON provider, avec ses avantages Premium. Unisson ne fait JAMAIS transiter d'audio : le serveur synchronise uniquement une file d'attente et un état de lecture (morceau, position, play/pause, horloge serveur). Chaque client lit localement le morceau équivalent dans son catalogue.

Providers v1 :

| Provider | Lecture / contrôle | Où tourne l'adaptateur |
|---|---|---|
| Spotify (Premium) | Web API Player / Spotify Connect (`PUT /me/player/play` avec `uris` + `position_ms`, `pause`, `seek`, `GET /me/player`). Scopes `user-modify-playback-state user-read-playback-state user-read-currently-playing`. Le serveur pilote l'app Spotify de l'utilisateur (PC ou mobile). | Serveur |
| Apple Music (abonné) | MusicKit JS v3 dans le navigateur (developer token JWT signé côté serveur avec la clé `.p8`, user token côté client). | Navigateur |
| YouTube Music (Premium) | App YTMDesktop v2.1+, Companion Server `http://localhost:9863/api/v1` (`changeVideo`, `seekTo`, `play`, `pause`, état en temps réel via Socket.IO, appairage `/auth/requestcode` puis `/auth/request`). | Petit agent desktop Tauri (barre système) qui relaie entre le serveur Unisson (WebSocket) et le Companion Server local |

Correspondance des morceaux : ISRC canonique. Spotify `search?q=isrc:XXX`, Apple `GET /v1/catalog/{storefront}/songs?filter[isrc]=...`, YouTube par recherche titre + artiste + durée (YouTube Data API v3 ou Odesli/song.link en repli). Mettre les correspondances en cache en base. Afficher clairement « indisponible sur ton provider » quand il n'y a pas de correspondance.

Synchronisation : le serveur fait autorité. Un client hors de la tolérance (~1,5 s) se recale par seek. `seekTo` YTMDesktop n'accepte que des secondes entières. Gérer arrivée en cours de morceau, fin de morceau → suivant, déconnexion / reconnexion, host qui quitte (transfert du rôle d'hôte).

Contraintes connues, à intégrer au plan :
- Spotify Development Mode depuis février 2026 : 5 utilisateurs autorisés maximum, compte développeur Premium, quota étendu réservé aux organisations à 250k MAU. La v1 est donc un projet privé ou entre amis. Le plan doit prévoir l'allowlist et le message d'erreur correspondant.
- Spotify Developer Policy : interdiction de mélanger le contenu Spotify avec d'autres sources audio. Unisson ne mixe rien et ne lit que du Spotify chez un utilisateur Spotify. Garder l'UI des métadonnées propre au provider de chaque utilisateur.
- YTMDesktop = desktop uniquement, non officiel. L'agent est optionnel et ne concerne que les utilisateurs YouTube Music.
- Pas de mobile natif en v1. Le web responsive suffit, Spotify fonctionne aussi sur mobile via Connect.

## Stack existante — à respecter, ne rien remplacer

Projet Better-T-Stack (`bts.jsonc`) : Turborepo + Bun 1.4.5, catalogue de versions dans le `package.json` racine.
- `apps/web` : React 19 + TanStack Router (routes fichiers, `src/routes`, groupe `_auth`), Tailwind v4, client oRPC (`src/utils/orpc.ts`), client Better Auth (`src/lib/auth-client.ts`), Tauri v2 déjà scaffoldé dans `apps/web/src-tauri`.
- `apps/server` : Hono sur Bun, handlers oRPC RPC (`/rpc`) + OpenAPI (`/api-reference`), Better Auth sur `/api/auth/*`, CORS incluant les `desktopOrigins`.
- `packages/api` (routers oRPC), `packages/auth` (`createAuth`, email/password actif), `packages/db` (Drizzle ORM 1.0 rc + PostgreSQL 18 via docker compose, `relations.ts`), `packages/ui` (shadcn partagé), `packages/config`.
- Env : Varlock (`.env.schema` par app, `bun run env:generate`, accès via `ENV`). Toute nouvelle variable (Spotify client id/secret, Apple team id / key id / clé `.p8`, clé YouTube Data API, `REUI_LICENSE_KEY`) passe par les schémas, jamais `process.env` brut.
- Qualité : Ultracite/Biome (`bun run check`, `bun run fix`), `bun run check-types`, règles de `AGENTS.md`.
- Déploiement : `docker-compose.yml` (web, server, postgres).

Points de conception que le plan DOIT trancher, avec justification à partir du code lu :
1. Transport temps réel : WebSocket Bun/Hono (`hono/bun` `upgradeWebSocket`) ou streaming oRPC (event iterator / SSE) + mutations oRPC. Recommander l'un et définir le protocole d'événements typé (zod) partagé.
2. Liaison des comptes providers avec Better Auth : `socialProviders.spotify` ou plugin `genericOAuth`, account linking, stockage et rafraîchissement des tokens. Apple Music user token et appairage YTMDesktop ne sont pas de l'OAuth : définir où et comment ils sont stockés.
3. Agent desktop : nouvelle app `apps/bridge` (Tauri tray minimal) ou réutilisation de `apps/web/src-tauri`. Je recommande une app séparée et légère, à confirmer ou réfuter.
4. Schéma Drizzle : `jam`, `jam_member` (provider, rôle, statut), `queue_item`, `track` (ISRC + métadonnées), `track_provider_match`, `provider_link`, plus migrations.
5. Stratégie de test : adaptateurs derrière une interface commune (`play / pause / seek / getPosition`) avec un faux provider pour tester le moteur de sync sans comptes réels.

## Skills et MCP à utiliser (les lire, pas seulement les citer)

Skills du repo (`.agents/skills/`) : `reui`, `shadcn`, `hono`, `better-auth-best-practices`, `better-auth-security-best-practices`, `turborepo`, `ultracite`, `vercel-react-best-practices`, `vercel-composition-patterns`, `web-design-guidelines`. Skills omo : `frontend`, `visual-qa`, `browser` (QA Playwright/omowright), `programming`, `bun`, `git`.

MCP (`.omo/mcp.json`) : `reui` (authentifié par `REUI_LICENSE_KEY`), `shadcn`, `better-auth`, ainsi que Context7 pour la doc à jour de Hono, oRPC, Drizzle 1.0, Better Auth, TanStack Router, Tauri v2, MusicKit JS et la Web API Spotify. Vérifier chaque API externe dans la doc, pas de mémoire.

## UI : ReUI Ultimate obligatoire

J'ai une licence **ReUI Ultimate**. Le plan doit exploiter les **blocs Pro** et les **Motion Icons**, pas du shadcn nu :
- Suivre le skill `reui` à la lettre : écrire pour chaque écran le plan en 7 points (surface, archetype, famille de conteneurs, densité, régions, états, motion), puis `compose_page` / `search` → installer avec `bunx --bun shadcn@latest add @reui/<name> --yes` → `get_component` / `get_examples` → adapter → `validate_usage` + `get_audit_checklist`.
- Lire `style` dans `apps/web/components.json` et `packages/ui/components.json` (base Base UI ou Radix) et coder contre cette base. Le registre `@reui` authentifié est déjà configuré. Vérifier que `REUI_LICENSE_KEY` est dans `.env.local` et que `get_project_context` le confirme.
- Icônes : `iconLibrary` est `lucide`. Le plan doit décider, après `search_icons`, entre passer l'app aux Motion Icons ReUI (cohérence d'une seule bibliothèque, règle ReUI) ou garder lucide avec une Motion Icon animée sur l'action principale de chaque écran. Ma préférence : Motion Icons partout où ReUI le permet. Lister les icônes retenues avec leur `previewUrl`.
- Écrans à couvrir, chacun mappé à un bloc ou exemple ReUI précis avec son `previewUrl` : landing/marketing, connexion et liaison des providers (onboarding), tableau de bord (mes jams), création de jam et invitation (lien + QR), salle de jam (lecteur en cours, file d'attente avec réordonnancement, participants avec leur provider et état de sync, recherche et ajout de morceaux), réglages du compte et des providers, page d'appairage de l'agent YTMDesktop. États vide / chargement / erreur pour chaque région de données, clair et sombre.

## Exigences du plan

- Plan décision-complète dans `.omo/plans/unisson.md` : vagues ordonnées avec dépendances, travail parallélisable regroupé, catégorie d'exécutant recommandée par tâche (`visual-engineering` pour l'UI ReUI, `deep` pour moteur de sync et adaptateurs, `quick` pour la config et l'env).
- Jalons livrables et démontrables séparément : M0 fondations (env, schéma, docker), M1 auth + liaison Spotify, M2 jams + invitations, M3 file partagée + correspondance ISRC, M4 moteur de sync + adaptateur Spotify, M5 adaptateur Apple Music, M6 agent YTMDesktop, M7 finition UI ReUI + QA visuelle + Docker.
- Pour chaque tâche : fichiers touchés, critère d'acceptation, et scénario de QA réel (commande `curl` sur l'API oRPC/OpenAPI, parcours navigateur omowright avec captures desktop et mobile, ou tests `bun test` du moteur de sync avec le faux provider). Indiquer quelles étapes nécessitent mes vrais comptes Spotify / Apple / YouTube Music et mes clés développeur.
- Lister ce que je dois fournir moi-même : app Spotify Developer + redirect URIs, Apple Developer Program + clé MusicKit, clé YouTube Data API, installation de YTMDesktop.
- Commits atomiques par incrément vérifié, au format observé dans `git log`.
