#!/usr/bin/env bash
# UAT probe — an error is not an absence.
#
# Why this file exists. The rule "absence IS the evidence" is sound only for PROVEN absence. On this
# branch the confusion between *absent* and *unreadable* has been closed once and came back twice
# through different doors:
#
#   round 18 — any probe error on a marketplace source was read as absence, and doctor DELETED the
#              table and its custom fields on that false premise, then reported ok=true;
#   round 20 — the new artifact-based host-presence rule reintroduced it: a broken symlink or an
#              EACCES root became "no artifacts", hence host-not-installed, hence a false-clean;
#   and a TOML single-quote decoding miss produced the same destruction by a third route.
#
# Fixing it a third time guarantees nothing. This probe turns the two review legs' manual attacks
# into a permanent, adversarial matrix so the confusion cannot come back a fourth time unnoticed.
#
# It is the counter-mutant idea applied to the gate: ADD a dangerous case without touching the
# existing suite, and see whether the product notices. A guard built from the examples it was given
# only protects those examples.
#
# WHAT IT TOUCHES: a throwaway HOME and throwaway host roots under a temp tree. It runs the built
# candidate doctor in --repair --dry-run only, so it mutates nothing of yours. No native host CLI is
# invoked by this probe itself; the dry run does not spawn them.
#
# Usage, from the repo root, after `npm ci && npm run build`:
#   bash docs/uat/probe-presence.sh
set -uo pipefail

DOCTOR_BIN="${DOCTOR_BIN:-$PWD/packages/h2a/dist/bin.js}"
[ -f "$DOCTOR_BIN" ] || {
  echo "ABANDON : $DOCTOR_BIN absent. Lance 'npm ci && npm run build' d-abord." >&2; exit 1; }

for name in CODEX_HOME CLAUDE_CONFIG_DIR; do
  eval "value=\${$name-}"
  [ -z "$value" ] && continue
  echo "ABANDON : $name est defini a '$value'. Ce probe pose ses propres racines ; lance 'unset $name'." >&2
  exit 1
done

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT=$(node --input-type=module -e 'import { pathToFileURL } from "node:url"; const [repo, scope] = process.argv.slice(1); const { scopedMkdtemp } = await import(pathToFileURL(repo + "/packages/h2a-runtime/src/scoped-temp.mjs")); console.log(scopedMkdtemp("run-", repo, scope));' "$repo_root" "uat-presence") || {
  echo "ABANDON : mktemp -d a echoue." >&2; exit 1; }
case "$ROOT" in
  /*/*) [ -d "$ROOT" ] || { echo "ABANDON : '$ROOT' n-est pas un repertoire." >&2; exit 1; };;
  *) echo "ABANDON : mktemp a rendu un chemin inattendu ('$ROOT')." >&2; exit 1;;
esac
# Le chmod 000 doit etre defait AVANT le rm, sinon le nettoyage echoue en silence.
trap 'chmod -R u+rwX "$ROOT" 2>/dev/null; rm -rf "$ROOT"' EXIT

VERDICT=0

# La presence de la CLI hote est la variable qui DECIDE de la conclusion. Ce probe doit donc la POSER
# explicitement, pas l-heriter de la machine : ma premiere version laissait `codex` sur le PATH pour les
# cas d-absence d-artefacts, donc l-hote etait << installe mais non configure >> et `host-not-installed`
# n-avait aucune raison de sortir. J-ai attribue au produit une erreur qui etait la mienne - exactement
# le defaut qui a fait rapporter une porte verte alors que la CI etait rouge.
PATH_NU="$ROOT/bin-nu"
mkdir -p "$PATH_NU"
for outil in node; do
  chemin=$(command -v "$outil") && ln -s "$chemin" "$PATH_NU/$outil"
done
PATH_SANS_CLI="$PATH_NU:/usr/bin:/bin"

# Rend les codes de finding de l-hote demande, ou la chaine "ILLISIBLE".
findings_de() { # $1=rapport json  $2=hote
  node -e '
    const fs = require("node:fs");
    try {
      const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const hosts = (r.checks && r.checks.hostInstallations && r.checks.hostInstallations.hosts) || [];
      const h = hosts.find((x) => x.host === process.argv[2]);
      process.stdout.write(h ? (h.findings || []).map((f) => f.code).join(",") : "HOTE-ABSENT");
    } catch { process.stdout.write("ILLISIBLE"); }
  ' "$1" "$2"
}
ok_de() { node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.ok))}catch{process.stdout.write("ILLISIBLE")}' "$1"; }

# UNE REVUE INDEPENDANTE A MESURE QUE CETTE MATRICE POUVAIT ETRE VERTE SUR UN PRODUIT CASSE.
# Mes branches << absent >> ne verifiaient que l-ABSENCE du code vise - or un rapport ILLISIBLE
# satisfait aussi << ce code est absent >>. Un produit rendant un JSON valide au cas 1 puis plantant
# aux cas 2, 3 et 4 faisait donc sortir la matrice a 0. C-est le fail-open, dans le fichier meme que
# j-avais ecrit pour l-empecher : un garde construit a partir des exemples qu-on lui a donnes ne
# protege que ces exemples.
#
# Chaque cas exige desormais TROIS choses, pas une : un rapport JSON LISIBLE, l-etat `ok` ATTENDU,
# et un finding POSITIF attendu. Nommer ce qui doit etre la vaut mieux que constater ce qui manque.
#
run_doctor_tty() { # $1=home $2=path $3=codex_home $4=out $5=err $6..=args
  local uat_home="$1" uat_path="$2" uat_codex="$3" uat_out="$4" uat_err="$5"
  shift 5
  if [ -t 0 ] || ! command -v script >/dev/null 2>&1; then
    if [ -n "$uat_codex" ]; then
      HOME="$uat_home" PATH="$uat_path" CODEX_HOME="$uat_codex" node "$DOCTOR_BIN" "$@" >"$uat_out" 2>"$uat_err"
    else
      HOME="$uat_home" PATH="$uat_path" node "$DOCTOR_BIN" "$@" >"$uat_out" 2>"$uat_err"
    fi
    return $?
  fi
  local qargs="" a
  for a in "$@"; do
    printf -v a '%q' "$a"
    qargs="$qargs $a"
  done
  local qbin qhome qpath qout qerr qcodex=""
  printf -v qbin '%q' "$DOCTOR_BIN"
  printf -v qhome '%q' "$uat_home"
  printf -v qpath '%q' "$uat_path"
  printf -v qout '%q' "$uat_out"
  printf -v qerr '%q' "$uat_err"
  if [ -n "$uat_codex" ]; then
    printf -v qcodex 'CODEX_HOME=%q ' "$uat_codex"
  fi
  script -q -e -c "HOME=$qhome PATH=$qpath ${qcodex}node $qbin$qargs >$qout 2>$qerr" /dev/null </dev/null >/dev/null 2>&1
}

# $1=numero $2=libelle $3=HOME $4=ok attendu (true|false) $5=finding EXIGE $6=finding INTERDIT
# $7=justification $8=PATH
cas() {
  local num="$1" libelle="$2" home="$3" ok_attendu="$4" exige="$5" interdit="$6" pourquoi="$7"
  local chemin="${8:-$PATH}"
  local bus="$home/bus" out="$home/rapport.json"
  run_doctor_tty "$home" "$chemin" "" /dev/null /dev/null init --root "$bus"
  run_doctor_tty "$home" "$chemin" "" "$out" /dev/null doctor --root "$bus" --repair --dry-run --format json
  local sortie=$?
  local f ok
  f=$(findings_de "$out" codex); ok=$(ok_de "$out")
  printf '  %s. %-46s sortie=%-2s ok=%-9s findings=%s\n' "$num" "$libelle" "$sortie" "$ok" "${f:-aucun}"

  # LE CODE DE SORTIE FAIT PARTIE DU CONTRAT. Une revue independante a mesure qu-un doctor mutant
  # emettant les JSON attendus mais sortant TOUJOURS 42 faisait passer les quatre cas et sortir la
  # sonde a 0. C-est exactement le correctif que j-avais deja ecrit pour probe-oracle.sh et que je
  # n-avais pas porte ici : un correctif limite a l-occurrence ou je l-avais trouve.
  local attendu; [ "$ok_attendu" = "true" ] && attendu=0 || attendu=2
  if [ "$sortie" != "$attendu" ]; then
    echo "     ECHEC : code de sortie $sortie, attendu $attendu pour ok=$ok_attendu."
    echo "             Le rapport et le code de sortie doivent dire la MEME chose. $pourquoi"
    VERDICT=1
  fi

  # 1. le rapport doit etre LISIBLE. Un JSON absent ou malforme n-est pas un succes silencieux.
  if [ "$f" = "ILLISIBLE" ] || [ "$ok" = "ILLISIBLE" ] || [ "$f" = "HOTE-ABSENT" ]; then
    echo "     ECHEC : rapport illisible ou hote absent du rapport. Un cas qu-on ne peut pas LIRE"
    echo "             n-est pas un cas qui PASSE. $pourquoi"
    VERDICT=1
    return 0
  fi
  # 2. l-etat ok doit etre celui attendu, explicitement.
  if [ "$ok" != "$ok_attendu" ]; then
    echo "     ECHEC : ok=$ok, attendu $ok_attendu. $pourquoi"
    VERDICT=1
  fi
  # 3. le finding EXIGE doit etre la - sinon la matrice serait satisfaite par un produit muet.
  if [ -n "$exige" ]; then
    case ",$f," in *",$exige,"*) ;; *) echo "     ECHEC : '$exige' attendu et ABSENT. $pourquoi"; VERDICT=1;; esac
  fi
  # 4. le finding INTERDIT ne doit pas y etre.
  if [ -n "$interdit" ]; then
    case ",$f," in *",$interdit,"*) echo "     ECHEC : '$interdit' present alors qu-il est INTERDIT ici. $pourquoi"; VERDICT=1;; *) ;; esac
  fi
}

echo "=== une erreur n-est pas une absence : matrice adverse ===================="
echo "  Sujet : doctor a-t-il le droit de conclure 'hote non installe' quand il n-a"
echo "  pas PU regarder ? Seuls ENOENT et ENOTDIR explicites l-autorisent."
echo

# --- 1. ENOENT franc : la racine n-existe pas. host-not-installed est LEGITIME.
H1="$ROOT/h1"; mkdir -p "$H1"
cas 1 "ENOENT franc, ET aucune CLI hote joignable" "$H1" true "host-not-installed" "" \
  "Absence prouvee sur les DEUX signaux : le seul cas qui autorise host-not-installed. La manche 19 en depend." \
  "$PATH_SANS_CLI"

# --- 2. symlink casse : la racine EXISTE en tant qu-entree, sa cible non.
H2="$ROOT/h2"; mkdir -p "$H2"; ln -s "$ROOT/cible-inexistante" "$H2/.codex"
cas 2 "symlink casse, sans CLI joignable" "$H2" false "host-config-unavailable" "host-not-installed" \
  "Un lien casse n-est pas une absence : c-est une installation cassee, et elle doit etre NOMMEE, pas seulement non-classee absente." \
  "$PATH_SANS_CLI"

# --- 3. parent illisible : la racine existe mais ne peut pas etre lue (EACCES).
H3="$ROOT/h3"; mkdir -p "$H3/verrou/.codex"
printf '[plugins."h2a-local-codex-99999@sentropic-local-codex-99999"]\nenabled = true\n' > "$H3/verrou/.codex/config.toml"
chmod 000 "$H3/verrou"
CODEX_HOME_CAS3="$H3/verrou/.codex"
H3BUS="$H3/bus"
run_doctor_tty "$H3" "$PATH" "" /dev/null /dev/null init --root "$H3BUS"
run_doctor_tty "$H3" "$PATH_SANS_CLI" "$CODEX_HOME_CAS3" "$H3/rapport.json" /dev/null doctor --root "$H3BUS" --repair --dry-run --format json
SORTIE3=$?
F3=$(findings_de "$H3/rapport.json" codex); OK3=$(ok_de "$H3/rapport.json")
printf '  3. %-46s sortie=%-2s ok=%-9s findings=%s\n' "CODEX_HOME declare, parent chmod 000 (EACCES)" "$SORTIE3" "$OK3" "${F3:-aucun}"
if [ "$SORTIE3" != "2" ]; then
  echo "     ECHEC : code de sortie $SORTIE3, attendu 2 sur une racine declaree illisible."
  VERDICT=1
fi
if [ "$F3" = "ILLISIBLE" ] || [ "$OK3" = "ILLISIBLE" ] || [ "$F3" = "HOTE-ABSENT" ]; then
  echo "     ECHEC : rapport illisible. Un cas qu-on ne peut pas LIRE n-est pas un cas qui PASSE."
  VERDICT=1
fi
case ",$F3," in
  *",host-config-unavailable,"*) ;;
  *) echo "     ECHEC : 'host-config-unavailable' attendu et ABSENT sur une racine declaree illisible."; VERDICT=1;;
esac
case ",$F3," in
  *",host-not-installed,"*)
    echo "     ECHEC : 'host-not-installed' sur une racine EXPLICITEMENT declaree que doctor n-a"
    echo "             pas pu lire. Declarer propre ce qu-on n-a pas regarde est un faux-propre."
    VERDICT=1;;
esac
if [ "$OK3" = "true" ]; then
  echo "     ECHEC : ok=true alors que la racine declaree est illisible. Indisponible doit etre bloquant."
  VERDICT=1
fi
chmod 755 "$H3/verrou" 2>/dev/null

# --- 4. controle positif : racine vide mais LISIBLE. Doit diagnostiquer, pas se taire.
H4="$ROOT/h4"; mkdir -p "$H4/.codex"
cas 4 "racine vide mais LISIBLE, sans CLI (controle positif)" "$H4" false "marketplace-missing" "host-not-installed" \
  "Une racine visible et vide est un artefact PRESENT : une installation a DIAGNOSTIQUER. Exiger un finding reel, sinon un produit muet passerait." \
  "$PATH_SANS_CLI"

echo
echo "=== comment conclure ====================================================="
if [ "$VERDICT" != "0" ]; then
  echo "  INVALIDE. Au moins un cas ci-dessus confond 'je n-ai pas pu regarder' avec"
  echo "  'il n-y a rien a regarder'. Une sûrete fondee sur une absence non prouvee est"
  echo "  un calendrier : elle tient jusqu-au premier lien casse ou au premier chmod."
  echo "  CODE DE SORTIE 1"
  exit 1
fi
echo "  VALIDE : seuls les cas d-absence PROUVEE concluent a un hote non installe,"
echo "  et les cas illisibles sont bloquants plutot que silencieux."
echo "  CODE DE SORTIE 0"
