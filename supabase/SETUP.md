# Supabase setup

The website uses Supabase Auth for passwords and Postgres for student, attendance, and score data. The browser only contains the publishable key. Never put a `service_role` or secret key in the website files.

## Set up the project

1. In the Supabase SQL Editor, run [`schema.sql`](./schema.sql).
2. Install and sign in to the Supabase CLI, then link this folder to project `cumntekhegacbptbcocc`.
3. Set a private, long bootstrap code. Use the same value once when creating the first admin:

   ```sh
   supabase secrets set BOOTSTRAP_ADMIN_CODE="replace-with-a-long-random-value" --project-ref cumntekhegacbptbcocc
   ```

4. Deploy the account-management function:

   ```sh
   supabase functions deploy manage-accounts --project-ref cumntekhegacbptbcocc
   ```

   Supabase provides the function's project URL and service-role environment variables. If `SUPABASE_SERVICE_ROLE_KEY` is not present in the function environment, add it there as a secret; never add it to the HTML.

5. Publish `index.html`, `student-login.html`, `admin.html`, and the `supabase/` folder together. Use an HTTP/HTTPS web server, not a `file://` URL.

## First admin and existing data

Open `admin.html`, choose **Create an Account**, and create the first admin using the bootstrap code from step 3. If old records are still in this browser's local storage, they are migrated during setup. If they are on another origin/browser, first download a backup from the old site, then sign in as admin and use **MIGRATE BACKUP FILE**. The old backup contains passwords; it is sent directly to your Supabase function over HTTPS so Supabase Auth can store them securely.

Students and admins can continue using their user IDs and passwords. The user IDs are mapped to internal Supabase Auth identities; no password is stored in the website database tables.

If setup stops partway through migration, sign in with the first admin and retry **MIGRATE LOCAL DATA** or **MIGRATE BACKUP FILE**. Migration is safe to retry. Supabase Auth enforces the password minimum configured in your project, so update any legacy passwords below that minimum before migrating.

## Import a student spreadsheet

After setup, open `admin.html`, sign in, and use **IMPORT STUDENTS FROM EXCEL** in the admin dashboard. The first worksheet must have `Student Name` and `User ID` columns. The import creates Supabase Auth accounts with each student's password set to the exact User ID; existing student IDs are skipped. The file is parsed in the browser and the account details are sent to the Edge Function over HTTPS.
