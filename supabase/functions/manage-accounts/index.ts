import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const bootstrapCode = Deno.env.get("BOOTSTRAP_ADMIN_CODE") ?? "";
const adminClient = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function requireText(value: unknown, field: string, maxLength = 100) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`Invalid ${field}.`);
  }
  return value.trim();
}

async function authEmail(username: string, role: "admin" | "student") {
  const input = new TextEncoder().encode(`${role}:${username.trim().toLowerCase()}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${role[0]}-${hex}@users.ssk.invalid`;
}

async function requireAdmin(request: Request) {
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    throw new Error("Admin sign-in is required.");
  }
  const token = authorization.slice("Bearer ".length);
  const { data: userData, error: userError } = await adminClient.auth.getUser(token);
  if (userError || !userData.user) throw new Error("Invalid or expired session.");

  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("role")
    .eq("id", userData.user.id)
    .maybeSingle();
  if (profileError) throw profileError;
  if (profile?.role !== "admin") throw new Error("Admin access is required.");
  return userData.user;
}

async function createAccount(
  username: string,
  password: string,
  displayName: string,
  role: "admin" | "student",
  studentId?: number,
) {
  const canonicalUsername = username.trim().toLowerCase();
  if (!canonicalUsername || canonicalUsername.length > 100) {
    throw new Error("Invalid user ID.");
  }
  const email = await authEmail(canonicalUsername, role);
  const { data: created, error: createError } = await adminClient.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (createError) throw createError;

  const userId = created.user.id;
  const { error: profileError } = await adminClient.from("profiles").insert({
    id: userId,
    username: canonicalUsername,
    display_name: displayName,
    role,
  });
  if (profileError) {
    await adminClient.auth.admin.deleteUser(userId);
    throw profileError;
  }

  if (role === "student") {
    const student = {
      name: displayName,
      username: canonicalUsername,
      auth_user_id: userId,
      ...(studentId === undefined ? {} : { id: studentId }),
    };
    const { error: studentError } = await adminClient.from("students").insert(student);
    if (studentError) {
      await adminClient.auth.admin.deleteUser(userId);
      throw studentError;
    }
  }
  return userId;
}

async function importLegacyData(data: Record<string, unknown>) {
  const legacyStudents = Array.isArray(data.students) ? data.students : [];
  const legacyAdmins = Array.isArray(data.admins) ? data.admins : [];
  const createdStudents = new Map<number, number>();

  for (const item of legacyStudents) {
    if (!item || typeof item !== "object") continue;
    const legacy = item as Record<string, unknown>;
    const username = requireText(legacy.user, "student user ID").toLowerCase();
    const password = requireText(legacy.pass, "student password", 256);
    const name = requireText(legacy.name, "student name");
    const oldId = Number(legacy.id);
    const studentId = Number.isSafeInteger(oldId) && oldId > 0 ? oldId : undefined;
    const { data: existingProfile, error: existingProfileError } = await adminClient
      .from("profiles")
      .select("id")
      .eq("role", "student")
      .eq("username", username)
      .maybeSingle();
    if (existingProfileError) throw existingProfileError;
    let authUserId = existingProfile?.id;
    if (!authUserId) {
      authUserId = await createAccount(username, password, name, "student", studentId);
    }
    const { data: row, error } = await adminClient
      .from("students")
      .select("id")
      .eq("auth_user_id", authUserId)
      .single();
    if (error) throw error;
    if (Number.isSafeInteger(oldId) && oldId > 0) createdStudents.set(oldId, Number(row.id));
  }

  for (const item of legacyAdmins) {
    if (!item || typeof item !== "object") continue;
    const legacy = item as Record<string, unknown>;
    const username = requireText(legacy.user, "admin user ID").toLowerCase();
    const password = requireText(legacy.pass, "admin password", 256);
    const name = requireText(legacy.name, "admin name");
    const { data: existing, error } = await adminClient
      .from("profiles")
      .select("id")
      .eq("role", "admin")
      .eq("username", username)
      .maybeSingle();
    if (error) throw error;
    if (!existing) await createAccount(username, password, name, "admin");
  }

  const legacyAttendance = data.attendance && typeof data.attendance === "object"
    ? data.attendance as Record<string, unknown>
    : {};
  const attendanceRows = Object.entries(legacyAttendance).flatMap(([key, status]) => {
    const separator = key.indexOf("|");
    if (separator < 1 || (status !== "Present" && status !== "Absent")) return [];
    const studentId = Number(key.slice(0, separator));
    const attendanceDate = key.slice(separator + 1);
    if (!createdStudents.has(studentId) || !/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) return [];
    return [{ student_id: createdStudents.get(studentId), attendance_date: attendanceDate, status }];
  });
  if (attendanceRows.length) {
    const { error } = await adminClient.from("attendance")
      .upsert(attendanceRows, { onConflict: "student_id,attendance_date" });
    if (error) throw error;
  }

  const legacyScores = Array.isArray(data.scores) ? data.scores : [];
  const scoreRows = legacyScores.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const score = item as Record<string, unknown>;
    const oldStudentId = Number(score.studentId);
    const points = Number(score.points);
    const scoreDate = typeof score.date === "string" ? score.date.slice(0, 10) : "";
    if (
      !createdStudents.has(oldStudentId) ||
      ![1, 2, 3].includes(points) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(scoreDate)
    ) return [];
    return [{
      id: String(score.id ?? crypto.randomUUID()),
      student_id: createdStudents.get(oldStudentId),
      points,
      achievement_date: scoreDate,
      created_at: typeof score.createdAt === "string" ? score.createdAt : new Date().toISOString(),
    }];
  });
  if (scoreRows.length) {
    const { error } = await adminClient.from("scores").upsert(scoreRows, { onConflict: "id" });
    if (error) throw error;
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond({ error: "Method not allowed." }, 405);

  try {
    const body = await request.json();
    const action = requireText(body.action, "action", 40);

    if (action === "bootstrap") {
      if (!bootstrapCode || body.code !== bootstrapCode) throw new Error("Invalid setup code.");
      const { count, error } = await adminClient
        .from("profiles")
        .select("id", { count: "exact", head: true })
        .eq("role", "admin");
      if (error) throw error;
      if (count) throw new Error("An admin account already exists. Sign in instead.");

      const username = requireText(body.username, "admin user ID");
      const password = requireText(body.password, "admin password", 256);
      const name = requireText(body.name, "admin name");
      await createAccount(username, password, name, "admin");
      await importLegacyData(body.legacyData && typeof body.legacyData === "object"
        ? body.legacyData as Record<string, unknown>
        : {});
      return respond({ ok: true });
    }

    await requireAdmin(request);

    if (action === "createStudent" || action === "createAdmin") {
      const role = action === "createStudent" ? "student" : "admin";
      const username = requireText(body.username, "user ID");
      const password = requireText(body.password, "password", 256);
      const name = requireText(body.name, "name");
      const studentId = role === "student" ? Number(body.studentId) : undefined;
      const userId = await createAccount(
        username,
        password,
        name,
        role,
        Number.isSafeInteger(studentId) && studentId! > 0 ? studentId : undefined,
      );
      return respond({ ok: true, userId });
    }

    if (action === "migrateLegacy") {
      await importLegacyData(body.legacyData && typeof body.legacyData === "object"
        ? body.legacyData as Record<string, unknown>
        : {});
      return respond({ ok: true });
    }

    if (action === "bulkCreateStudents") {
      if (!Array.isArray(body.students) || body.students.length < 1 || body.students.length > 500) {
        throw new Error("Provide between 1 and 500 students.");
      }
      const entries = body.students.map((item: unknown, index: number) => {
        if (!item || typeof item !== "object") throw new Error("Invalid student row.");
        const row = item as Record<string, unknown>;
        const rowNumber = Number(row.rowNumber);
        return {
          name: requireText(row.name, "student name"),
          username: requireText(row.username, "student user ID"),
          rowNumber: Number.isSafeInteger(rowNumber) && rowNumber >= 2 ? rowNumber : index + 2,
        };
      });
      const seen = new Set<string>();
      const failedRows: Array<{ row: number; reason: string }> = [];
      let imported = 0;
      let skipped = 0;

      for (const student of entries) {
        const username = student.username.toLowerCase();
        if (seen.has(username)) {
          skipped++;
          continue;
        }
        seen.add(username);

        const { data: existing, error } = await adminClient
          .from("profiles")
          .select("id")
          .eq("role", "student")
          .eq("username", username)
          .maybeSingle();
        if (error) throw error;
        if (existing) {
          skipped++;
          continue;
        }

        try {
          await createAccount(student.username, student.username, student.name, "student");
          imported++;
        } catch (error) {
          failedRows.push({
            row: student.rowNumber,
            reason: error instanceof Error ? error.message : "Account creation failed.",
          });
        }
      }
      return respond({ imported, skipped, failedRows });
    }

    if (action === "updateStudent") {
      const studentId = Number(body.studentId);
      if (!Number.isSafeInteger(studentId) || studentId <= 0) throw new Error("Invalid student.");
      const username = requireText(body.username, "user ID").toLowerCase();
      const name = requireText(body.name, "name");
      const { data: student, error: lookupError } = await adminClient
        .from("students")
        .select("auth_user_id")
        .eq("id", studentId)
        .single();
      if (lookupError) throw lookupError;
      const { data: duplicate, error: duplicateError } = await adminClient
        .from("profiles")
        .select("id")
        .eq("role", "student")
        .eq("username", username)
        .neq("id", student.auth_user_id)
        .maybeSingle();
      if (duplicateError) throw duplicateError;
      if (duplicate) throw new Error("Student User ID already exists.");
      const authUpdate: { email: string; password?: string } = {
        email: await authEmail(username, "student"),
      };
      if (typeof body.password === "string" && body.password) authUpdate.password = body.password;
      const { error: authError } = await adminClient.auth.admin.updateUserById(
        student.auth_user_id,
        authUpdate,
      );
      if (authError) throw authError;
      const { error: profileError } = await adminClient.from("profiles")
        .update({ username, display_name: name })
        .eq("id", student.auth_user_id);
      if (profileError) throw profileError;
      const { error: studentError } = await adminClient.from("students")
        .update({ username, name })
        .eq("id", studentId);
      if (studentError) throw studentError;
      return respond({ ok: true });
    }

    if (action === "deleteStudent") {
      const studentId = Number(body.studentId);
      if (!Number.isSafeInteger(studentId) || studentId <= 0) throw new Error("Invalid student.");
      const { data: student, error } = await adminClient
        .from("students")
        .select("auth_user_id")
        .eq("id", studentId)
        .single();
      if (error) throw error;
      const { error: deleteError } = await adminClient.auth.admin.deleteUser(student.auth_user_id);
      if (deleteError) throw deleteError;
      return respond({ ok: true });
    }

    return respond({ error: "Unknown action." }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed.";
    return respond({ error: message }, 400);
  }
});
