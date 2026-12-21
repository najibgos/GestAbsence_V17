import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { getCurrentUser, isStaff, resolveEtablissementId } from "@/lib/auth";
import { parseAbsenceHistoryExcel, deaccent, ParsedAbsenceRow } from "@/lib/excel";

// ============================================================
// Import de l'historique des absences (fichier Excel exporté
// depuis la page « Historique des Absences »).
// ============================================================
// Chaque ligne du fichier = une absence réelle (date, matière,
// enseignant, élève, statut, justification). Les lignes partageant
// la même (date, classe, matière, enseignant, groupe) sont regroupées
// dans une SEULE séance d'import, avec autant d'absences que d'élèves.
//
// Identifiants des absences importées : la matière de la séance est
// préfixée « Historique importé — » (FR) / « سجل مستورد — » (AR).
// Un ré-import REMPLACE les absences importées précédemment
// (idempotent) ; les absences saisies normalement via l'appel ne
// sont jamais touchées.
const IMPORT_SUBJECT_PREFIX = "Historique importé — ";
const IMPORT_SUBJECT_AR_PREFIX = "سجل مستورد — ";
const IMPORT_SYSTEM_EMAIL = "import-system@gestabsence.local";
const IMPORT_CHUNK_SIZE = 500;

/** ISO yyyy-mm-dd → Date à 08:00 UTC (affichage stable quel que soit le fuseau). */
function sessionDate(dateIso: string): Date {
  const [y, m, d] = dateIso.split("-").map((n) => parseInt(n, 10));
  return new Date(Date.UTC(y, m - 1, d, 8, 0, 0));
}

function newImportId(): string {
  return `imp_${randomUUID().replace(/-/g, "")}`;
}

/** Enseignant « système » (non connectable) pour les séances sans enseignant reconnu. */
async function resolveImportTeacherId(): Promise<string> {
  let user = await db.user.findUnique({
    where: { email: IMPORT_SYSTEM_EMAIL },
    include: { teacher: { select: { id: true } } },
  });
  if (!user) {
    user = await db.user.create({
      data: {
        email: IMPORT_SYSTEM_EMAIL,
        name: "Import Système (historique)",
        password: randomUUID(), // inconnu → compte non connectable
        role: "ENSEIGNANT",
      },
      include: { teacher: { select: { id: true } } },
    });
  }
  if (user.teacher) return user.teacher.id;
  const teacher = await db.teacher.create({
    data: { userId: user.id, firstName: "Import", lastName: "Système", matiere: "—" },
    select: { id: true },
  });
  return teacher.id;
}

/** Résout élèves / classes / groupes / enseignants référencés par le fichier. */
async function resolveReferences(rows: ParsedAbsenceRow[], etabId: string | null) {
  const codes = [...new Set(rows.map((r) => r.codeMassar))].filter(Boolean);

  const students = await db.student.findMany({
    where: { codeMassar: { in: codes }, ...(etabId ? { etablissementId: etabId } : {}) },
    select: { id: true, codeMassar: true, classeId: true, groupId: true },
  });
  const studentByCode = new Map(students.map((s) => [s.codeMassar.toUpperCase(), s]));

  const classes = await db.classe.findMany({
    where: etabId ? { etablissementId: etabId } : {},
    select: { id: true, code: true },
  });
  const classeByCode = new Map<string, string>();
  for (const c of classes) {
    classeByCode.set(deaccent(c.code), c.id);
    classeByCode.set(deaccent(c.code).replace(/\s/g, ""), c.id);
  }

  const classeIds = [...new Set(rows.map((r) => classeByCode.get(deaccent(r.classeCode)) || "").filter(Boolean))];
  const groupes = await db.groupe.findMany({
    where: { classeId: { in: classeIds } },
    select: { id: true, code: true, classeId: true },
  });
  const groupeByKey = new Map(
    groupes.map((g) => [`${g.classeId}|${deaccent(g.code)}`, g.id])
  );

  const teachers = await db.teacher.findMany({
    where: etabId ? { etablissementId: etabId } : {},
    select: { id: true, firstName: true, lastName: true },
  });
  // Le fichier écrit « Nom Prénom » ; on accepte aussi « Prénom Nom ».
  const teacherByName = new Map<string, string>();
  for (const t of teachers) {
    teacherByName.set(deaccent(`${t.lastName} ${t.firstName}`), t.id);
    teacherByName.set(deaccent(`${t.firstName} ${t.lastName}`), t.id);
  }

  return { studentByCode, classeByCode, groupeByKey, teacherByName };
}

/** Séances issues des lignes du fichier, regroupées par (date, classe, matière, prof, groupe). */
async function buildImportPlan(rows: ParsedAbsenceRow[], etabId: string | null) {
  const { studentByCode, classeByCode, groupeByKey, teacherByName } =
    await resolveReferences(rows, etabId);

  const plan: {
    sessionId: string;
    date: string;
    classeId: string;
    subject: string;
    teacherId: string;
    groupId: string | null;
    absences: { studentId: string; status: string; justified: boolean; oriented: boolean; reason: string | null }[];
  }[] = [];
  const byKey = new Map<string, (typeof plan)[number]>();
  const errors: string[] = [];
  let skippedUnknownStudent = 0;
  let skippedInvalidDate = 0;
  let skippedInvalidStatus = 0;

  // Enseignant système résolu une seule fois (fallback quand le nom du
  // fichier ne correspond à aucun enseignant de la base).
  let cachedImportTeacherId: string | null = null;
  const getImportTeacherId = async () => {
    if (!cachedImportTeacherId) cachedImportTeacherId = await resolveImportTeacherId();
    return cachedImportTeacherId;
  };

  for (const r of rows) {
    const student = studentByCode.get(r.codeMassar);
    if (!student) {
      skippedUnknownStudent++;
      if (errors.length < 20)
        errors.push(`${r.codeMassar} (${r.studentName || "élève inconnu"}) : élève introuvable dans l'établissement`);
      continue;
    }
    if (!r.date) {
      skippedInvalidDate++;
      if (errors.length < 20)
        errors.push(`${r.codeMassar} : date illisible « ${r.dateRaw} »`);
      continue;
    }
    if (!r.status) {
      skippedInvalidStatus++;
      continue;
    }

    const classeId = (r.classeCode && classeByCode.get(deaccent(r.classeCode))) || student.classeId;
    const groupId = (r.groupeCode && groupeByKey.get(`${classeId}|${deaccent(r.groupeCode)}`)) || null;
    const teacherId = r.teacherName && teacherByName.get(deaccent(r.teacherName))
      ? teacherByName.get(deaccent(r.teacherName))!
      : await getImportTeacherId();
    const key = `${r.date}|${classeId}|${r.subject}|${teacherId}|${groupId ?? "-"}`;

    let session = byKey.get(key);
    if (!session) {
      session = {
        sessionId: newImportId(),
        date: r.date,
        classeId,
        subject: r.subject,
        teacherId,
        groupId,
        absences: [],
      };
      byKey.set(key, session);
      plan.push(session);
    }
    session.absences.push({
      studentId: student.id,
      status: r.status,
      justified: r.justified ?? false,
      oriented: r.oriented ?? false,
      reason: r.reason ?? null,
    });
  }

  return { plan, errors, skippedUnknownStudent, skippedInvalidDate, skippedInvalidStatus };
}

export async function POST(req: NextRequest) {
  const user = await getCurrentUser(req);
  if (!user || !isStaff(user.role)) {
    return NextResponse.json({ error: "Accès refusé" }, { status: 403 });
  }
  const etabId = await resolveEtablissementId(user);
  try {
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const mode = (formData.get("mode") as string) || "preview";

    if (!file) {
      return NextResponse.json({ error: "Aucun fichier fourni" }, { status: 400 });
    }

    const buffer = await file.arrayBuffer();
    const { rows, detectedHeaders, totalRows } = parseAbsenceHistoryExcel(buffer);

    if (totalRows === 0) {
      return NextResponse.json({
        error:
          "Aucune absence reconnue dans le fichier. Vérifiez le format (colonnes : Date, Code Massar, Statut… — fichier exporté depuis l'historique des absences).",
        detectedHeaders,
      }, { status: 400 });
    }

    if (mode === "preview") {
      const { studentByCode, classeByCode } = await resolveReferences(rows, etabId);
      const enriched = rows.map((r) => ({
        ...r,
        studentFound: studentByCode.has(r.codeMassar),
        classeResolved: !!(r.classeCode && classeByCode.get(deaccent(r.classeCode))),
      }));
      return NextResponse.json({
        rows: enriched,
        detectedHeaders,
        totalRows,
        studentsMatched: enriched.filter((r) => r.studentFound).length,
        studentsUnknown: enriched.filter((r) => !r.studentFound).length,
        invalidDates: rows.filter((r) => !r.date).length,
      });
    }

    // mode === "commit"
    const { plan, errors, skippedUnknownStudent, skippedInvalidDate, skippedInvalidStatus } =
      await buildImportPlan(rows, etabId);

    // Idempotence : purge des absences issues d'un import précédent
    // (la suppression de la séance cascade sur ses absences)
    await db.session.deleteMany({
      where: {
        subject: { startsWith: IMPORT_SUBJECT_PREFIX },
        ...(etabId ? { classe: { etablissementId: etabId } } : {}),
      },
    });

    let absencesCreated = 0;
    let retardsCreated = 0;
    const sessionRows: {
      id: string;
      teacherId: string;
      classeId: string;
      groupId: string | null;
      date: Date;
      subject: string;
      subjectAr: string;
      attendanceDone: boolean;
      attendanceAt: Date;
    }[] = [];
    const absenceRows: {
      studentId: string;
      sessionId: string;
      status: string;
      justified: boolean;
      oriented: boolean;
      reason: string | null;
      createdAt: Date;
    }[] = [];

    for (const s of plan) {
      const date = sessionDate(s.date);
      sessionRows.push({
        id: s.sessionId,
        teacherId: s.teacherId,
        classeId: s.classeId,
        groupId: s.groupId,
        date,
        subject: `${IMPORT_SUBJECT_PREFIX}${s.subject}`,
        subjectAr: `${IMPORT_SUBJECT_AR_PREFIX}${s.subject}`,
        attendanceDone: true, // séance importée : aucun rappel « appel non fait »
        attendanceAt: date,
      });
      for (const a of s.absences) {
        absenceRows.push({
          studentId: a.studentId,
          sessionId: s.sessionId,
          status: a.status,
          justified: a.justified,
          oriented: a.oriented,
          reason: a.reason,
          createdAt: date, // l'historique suit la date réelle de l'absence
        });
        if (a.status === "ABSENT") absencesCreated++;
        else retardsCreated++;
      }
    }

    // Insertion groupée par lots (createMany ne renvoie pas d'ids → ids explicites)
    for (let i = 0; i < sessionRows.length; i += IMPORT_CHUNK_SIZE) {
      await db.session.createMany({ data: sessionRows.slice(i, i + IMPORT_CHUNK_SIZE) });
    }
    for (let i = 0; i < absenceRows.length; i += IMPORT_CHUNK_SIZE) {
      await db.absence.createMany({ data: absenceRows.slice(i, i + IMPORT_CHUNK_SIZE) });
    }

    return NextResponse.json({
      totalRows,
      absencesCreated,
      retardsCreated,
      sessionsCreated: sessionRows.length,
      skippedUnknownStudent,
      skippedInvalidDate,
      skippedInvalidStatus,
      errors,
    });
  } catch (e) {
    console.error("[absences/import]", e);
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 });
  }
}
