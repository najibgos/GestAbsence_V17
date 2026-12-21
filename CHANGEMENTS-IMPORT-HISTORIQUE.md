# Import de l'historique des absences — Notes de modification

## Ce qui a été demandé

1. **Annuler** les modifications précédentes (import des compteurs d'absences depuis la
   liste élèves) — fait : `excel.ts`, `students/import/route.ts`, `admin-students.tsx`
   et `i18n.ts` ont été restaurés **à l'identique** du zip d'origine (vérifié par diff).
2. **Ajouter une option pour charger l'historique des absences** dans la page
   « Historique des Absences », à partir d'un fichier Excel exporté depuis cette même
   page (ex. `historique_TCSF-9_2026-12-21.xlsx`).

## Nouvelle fonctionnalité

Dans la page **Historique des Absences**, un onglet **« Importer »** apparaît pour le
surveillant et le directeur (pas pour les enseignants) :

1. Choisir le fichier Excel exporté de la page (bouton-zone « Glissez-déposez… ou
   cliquez pour parcourir ») ;
2. **Aperçu** : chaque ligne est analysée et affichée (date inversée, élève reconnu ou
   marqué « inconnu », matière, enseignant, statut, justification) + compteurs récapitulatifs ;
3. **Confirmer l'import** : les absences sont créées dans la base avec leur **date
   réelle**, la **matière**, le **statut** (Absent/Retard), la **justification**,
   l'**orientation** et le **motif**.

## Comportement

- **Format reconnu** : les fichiers exportés par la page elle-même (FR **et** AR :
  entêtes « Date, Classe, Groupe, Matière, Enseignant, Élève, Code Massar, Statut,
  Justifiée, Orientée, Motif » et leurs équivalents arabes). Les dates « 21 déc. 2026 »,
  « 21 ديسمبر 2026 », « 2026-12-21 », « 21/12/2026 » sont acceptées.
- **Regroupement** : les lignes de même (date, classe, matière, enseignant, groupe)
  sont regroupées dans **une seule séance** avec autant d'absences que d'élèves —
  ex. le fichier TCSF-9 : 96 absences → 21 séances.
- **Enseignant** : si le nom du fichier correspond à un enseignant de la base
  (« Nom Prénom », comparaison sans accents), la séance lui est rattachée ; sinon un
  compte système « Import Système » (non connectable) est utilisé.
- **Élèves** : seuls les élèves **existants** (importés via la liste élèves) sont pris
  en compte ; les lignes d'un code Massar inconnu sont ignorées et signalées dans
  l'aperçu et le résultat (l'élève doit d'abord être créé/importé).
- **Idempotence** : ré-importer un historique **remplace** les absences importées
  précédemment (séances dont la matière commence par « Historique importé — » /
  « سجل مستورد — ») — aucun doublon possible.
- Les absences **saisies normalement** via l'appel des enseignants ne sont jamais touchées.
- Les séances importées sont marquées `attendanceDone` → **aucun rappel** « appel non fait ».
- L'historique importé apparaît dans les onglets « Par élève » et « Par classe » avec
  sa date réelle, et compte dans les statistiques et seuils.

## Fichiers modifiés

| Fichier | Modification |
|---|---|
| `src/lib/excel.ts` | + `parseAbsenceHistoryExcel` (entêtes FR/AR), `parseExcelDate` (dates FR/AR/ISO), `parseOuiNon`, `parseStatut`. Le fichier original reste inchangé avant ces ajouts. |
| `src/app/api/absences/import/route.ts` | **Nouveau** : POST multipart `mode=preview|commit` — réservé au personnel (SURVEILLANT/DIRECTEUR), isolation par établissement, regroupement en séances, création groupée (`createMany` par lots de 500), purge idempotente des imports précédents. |
| `src/components/absence-history.tsx` | Onglet « Importer » (visible si rôle staff via `/api/auth/me`), zone de dépôt de fichier, aperçu filtrable, confirmation, toast récapitulatif. |
| `src/lib/i18n.ts` | 6 nouveaux libellés FR/AR (description, compteurs, résultat). |

## Tests exécutés (27 vérifications + test de rôle, tous passés)

Sur le fichier réel `historique_TCSF-9_2026-12-21.xlsx`, application lancée en local
(SQLite) avec la classe TCSF-9, les 22 élèves du fichier et l'enseignante « Lamrabih » :

- **10 cas unitaires** de dates : « 21 déc. 2026 », « 1 déc. 2026 », ISO, « 21/12/2026 »,
  « 21 décembre 2026 », « 21 ديسمبر 2026 », « 21 دجنبر 2026 », chaînes invalides ;
- aperçu : 96 lignes, 96 élèves reconnus, 0 date illisible, matière sans préfixe ;
- commit : **96 absences créées en 21 séances** (14 dates distinctes), 0 ligne ignorée ;
- vérification directe en base : nombre d'absences, de séances, dates distinctes,
  `attendanceDone`, motifs « — » filtrés ;
- séances « علوم الحياة والأرض » rattachées à **Mme Lamrabih** (nom reconnu), les
  autres au compte système ;
- lecture via l'API publique : 16 absences pour F178055382 avec leurs dates réelles
  (21/12, 18/12, 16/12, …) et matières conformes ;
- **ré-import du même fichier : aucun doublon** (96 absences / 21 séances inchangées) ;
- fichier avec 1 code Massar inconnu : 95 créées, 1 ligne signalée ;
- **enseignant → HTTP 403** (import réservé au surveillant/directeur) ;
- `tsc --noEmit` : aucune erreur dans le code modifié (erreurs préexistantes de
  `examples/` et `scripts/db-*.ts` inchangées, ignorées par le build) ; ESLint : OK.

## Déploiement

**Aucune migration Prisma** (aucun changement de schéma). Déployez sur Vercel comme
d'habitude : l'onglet « Importer » apparaîtra dans « Historique des Absences » pour le
surveillant et le directeur.

> Conseil d'usage : importez d'abord la liste élèves (pour créer les 22 comptes), puis
> l'historique de chaque classe — sinon les lignes des élèves inconnus seront ignorées.
