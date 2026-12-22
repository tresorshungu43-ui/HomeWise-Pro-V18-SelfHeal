# HomeWise

HomeWise est une application de budget étudiant en français. Elle fonctionne comme une PWA et conserve les données localement; un serveur Express et PostgreSQL ajoutent les comptes cloud, la synchronisation et les fonctions de supervision.

## Prérequis

- Node.js 18 ou une version plus récente
- npm
- PostgreSQL pour les fonctions cloud (facultatif pour l’usage local)

## Démarrage local

```powershell
npm install
Copy-Item .env.example .env
npm start
```

Ouvrir `http://localhost:3000`. Adapter `DATABASE_URL` et `JWT_SECRET` dans `.env` avant d’utiliser les fonctions cloud. Le serveur initialise son schéma au démarrage. Ne publiez jamais `.env` et n’utilisez pas les valeurs d’exemple en production.

Si l’interface est ouverte avec Live Server sur `http://localhost:5500`, laisser aussi le serveur Node démarré sur le port `3000`. En développement, les appels API du port `5500` sont redirigés vers `3000` et les origines locales sont autorisées par CORS.

Commandes de développement et de vérification :

```powershell
npm run dev
npm run build
npm test
```

`npm run build` vérifie la syntaxe des scripts JavaScript du projet. `npm test` lance les tests Node configurés.

## Fonctions principales

- Budget, carnet, rappels et réserve de sécurité disponibles localement
- Synchronisation cloud authentifiée avec une file d’opérations idempotentes
- Comptes étudiants avec mot de passe et PIN
- Liens de suivi Parent révocables, à durée limitée et en lecture seule
- Notifications navigateur
- JC, réservée aux comptes Prime dont le statut est validé par le serveur
- Éligibilité Prime au mérite, avec examen côté supervision

`admin.html` ouvre maintenant la centrale serveur protégée par identifiant, mot de passe et TOTP. `admin-demo.html` conserve l’ancienne maquette locale; elle est bloquée par le serveur et ne doit pas traiter de vrais comptes. Les rôles propriétaire, réviseur et consultation contrôlent les actions; les validations sont inscrites dans le journal d’audit.

## Configuration du serveur

Les variables sont documentées dans `.env.example`. En production, le serveur exige notamment :

- `DATABASE_URL`
- un `JWT_SECRET` aléatoire d’au moins 32 caractères
- `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`, `ADMIN_TOTP_SECRET` et `ADMIN_TOTP_ENCRYPTION_KEY`
- `TRUST_PROXY_HOPS` réglé au nombre exact de proxys de confiance
- un `RESET_BASE_URL` HTTPS public
- SMTP et Twilio configurés pour transmettre les liens de réinitialisation
- `CORS_ORIGIN` limité aux origines HTTPS autorisées

Configure les secrets dans l’environnement privé de l’hébergeur. Ne mets jamais de secret dans un fichier frontend, un dépôt Git ou une capture d’écran. Les limites de requêtes intégrées sont locales à un processus; plusieurs instances nécessitent une limitation partagée au niveau de la passerelle ou du proxy.

Pour créer le premier compte propriétaire localement, lance `npm run admin:setup` dans un terminal privé, ajoute les valeurs affichées à l’environnement serveur, puis redémarre HomeWise. Le script génère un mot de passe aléatoire et un secret TOTP; configure l’URI affichée dans une application authenticator et conserve les éléments de récupération dans un gestionnaire de mots de passe. Les réviseurs et comptes de consultation peuvent ensuite être créés depuis la centrale; leur secret MFA est affiché une seule fois.

`PRIME_ALLOWLIST_PHONES` est une liste facultative de numéros séparés par des virgules. Elle est chargée au démarrage du serveur et doit rester privée.

## Sauvegardes et reprise

`npm run db:backup` appelle `pg_dump`, chiffre le dump PostgreSQL avec AES-256-GCM via `BACKUP_ENCRYPTION_KEY`, et conserve localement 14 jours de fichiers chiffrés dans `backups/`. Le répertoire est ignoré par Git et refusé par le serveur statique. `pg_dump` doit être installé sur la machine. Pour une vraie reprise après panne, copie automatiquement ces fichiers vers un stockage hors machine chiffré et conserve la clé de sauvegarde dans un gestionnaire de secrets séparé. L’application ne configure pas à elle seule un stockage distant ni une tâche planifiée.

La restauration exige explicitement `RESTORE_DATABASE_URL`, `RESTORE_TARGET_ISOLATED=YES` et `CONFIRM_RESTORE=YES`; `npm run db:restore -- <fichier-chiffré>` restaure avec `pg_restore --clean` vers cette base isolée. Vérifie la base cible avant l’opération, puis exécute les parcours de connexion, synchronisation et demandes Prime sur la copie restaurée avant toute promotion.

## API

Les routes principales sont :

- `GET /api/v1/health`
- `POST /api/v1/register` et `POST /api/v1/login`
- `POST /api/v1/sync` et `GET /api/v1/sync` (Bearer JWT)
- `POST /api/v1/parent-shares`, `GET /api/v1/parent-shares/:token` et `POST /api/v1/parent-shares/revoke`
- `POST /api/v1/pro-requests` et `GET /api/v1/account/status`
- `GET /api/v1/jc/status`
- `POST /api/v1/admin/login` (mot de passe + TOTP)
- `/api/v1/admin/students`, `/api/v1/admin/pro-requests` et `/api/v1/admin/prime-merit/eligible` (JWT administrateur)
- `GET /api/v1/admin/audit` et `GET /api/v1/admin/security/summary` (JWT administrateur)

## Bouclier adaptatif

HomeWise renforce temporairement la limitation d’une adresse réseau après plusieurs échecs de connexion, jetons invalides ou dépassements de quota. Les pauses augmentent en cas de récidive. Le serveur conserve un journal borné de signaux sans mot de passe, PIN, jeton ni adresse IP en clair. Les compteurs sont en mémoire et repartent au redémarrage; pour plusieurs instances ou les attaques volumétriques, configure un WAF et une limitation partagée au niveau de la passerelle. Aucun logiciel ne peut garantir une absence totale de vulnérabilité. Le résumé protégé est disponible sur `GET /api/v1/admin/security/summary`. En production, renseigne aussi `TRUST_PROXY_HOPS` avec le nombre exact de proxys fiables (0 en accès direct, généralement 1 derrière un reverse proxy).

## JC Prime et fournisseurs IA

Les routes `GET /api/v1/jc/providers` et `POST /api/v1/jc/ask` exigent un JWT valide et vérifient le statut Prime côté serveur. Configure au moins une clé parmi `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` et `OPENAI_API_KEY` dans l’environnement du serveur. Les secrets ne doivent jamais être placés dans le navigateur.

L’envoi externe est désactivé par défaut et requiert le consentement de l’utilisateur dans l’app. Le partage du résumé budgétaire anonymisé est une option distincte. Sans clé fournisseur, l’analyse locale reste disponible.

## Mise en production

Avant d’ouvrir le service au public, configure et vérifie PostgreSQL, HTTPS, les origines CORS, SMTP, Twilio et les secrets de webhook. Teste les parcours de réinitialisation et de synchronisation avec les fournisseurs configurés, puis vérifie l’installation et la mise à jour de la PWA sur mobile et ordinateur. Les tests locaux ne valident pas les services externes.
