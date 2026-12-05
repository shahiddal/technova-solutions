# TechNova Solutions

A responsive IT company website built with the MERN stack (MongoDB, Express, React, Node.js).

## Tech Stack

- **Frontend:** React 19, React Router, Tailwind CSS, Axios, Vite
- **Backend:** Node.js, Express 5, Mongoose
- **Database:** MongoDB

## Features

- Responsive dark UI (mobile, tablet, desktop)
- Pages: Home, About, Services, Portfolio, Blog, Contact
- Detail pages for each service, project and blog post
- 404 page for unknown URLs
- Enquiry form (name, email, phone, company, service, message) saved to MongoDB, with optional email notification
- "Enquire Now" buttons on service and project pages preselect the service/project
- Server-side validation (required fields, email format, length limits)
- Rate limiting on the contact and enquiry APIs (5 requests per IP every 15 minutes)
- Spam honeypot and duplicate-submit protection on enquiries
- CORS restricted to the frontend URL

## Project Structure

```
technova-solutions/
├── client/                # React frontend (Vite)
│   └── src/
│       ├── components/    # Navbar, Footer
│       └── Pages/         # Page components
└── server/                # Express backend
    ├── config/            # MongoDB connection
    ├── controllers/       # Request handlers
    ├── models/            # Mongoose models
    ├── routes/            # API routes
    └── server.js          # App entry point
```

## Run Locally

### 1. Backend

```bash
cd server
npm install
cp .env.example .env   # then fill in MONGO_URI
npm run dev
```

The API runs on `http://localhost:5000`.

### 2. Frontend

```bash
cd client
npm install
cp .env.example .env   # optional, defaults to http://localhost:5000
npm run dev
```

The site runs on `http://localhost:5173`.

## Environment Variables

**server/.env**

| Variable      | Description                                         |
| ------------- | --------------------------------------------------- |
| `PORT`        | API port (default `5000`)                           |
| `MONGO_URI`   | MongoDB connection string                           |
| `CLIENT_URL`  | Allowed frontend URL(s) for CORS, comma-separated (default `http://localhost:5173`) |
| `DNS_SERVERS` | Optional DNS servers if SRV lookups fail on your network |
| `RESEND_API_KEY` | [Resend](https://resend.com) API key for enquiry emails (server only, never in the client) |
| `MAIL_FROM` | Sender address for enquiry emails; its domain must be verified in Resend |
| `ENQUIRY_EMAIL_TO` | Inbox that receives new enquiry notifications |
| `ADMIN_AUTH_SECRET` | Secret that signs admin sessions (32+ random characters); admin login is off without it |
| `ADMIN_EMAIL` | Optional default email for `npm run create-admin` |
| `ADMIN_PROXY_SECRET` | Production only, same value on Render and Vercel: locks `/api/admin` to the Vercel proxy |
| `NODE_ENV` | Set to `production` on the server so the admin cookie is always `Secure` |

Email notifications are sent only when `RESEND_API_KEY`, `MAIL_FROM` and `ENQUIRY_EMAIL_TO` are all set; otherwise enquiries are just saved to MongoDB. The email is sent after the enquiry is saved; if it fails, the failure is logged and the visitor still gets the normal success response.

**client/.env**

| Variable       | Description                                  |
| -------------- | -------------------------------------------- |
| `VITE_API_URL` | Backend URL (default `http://localhost:5000`) |

## Content (services, projects, blogs)

Content lives in MongoDB and the site reads it from the public API. The files in
`client/src/data/` (`services.js`, `projects.js`, `blogs.js`) are the seed source:
the frontend no longer imports them.

```bash
cd server
npm run seed   # imports client/src/data into the database from MONGO_URI
```

The seed matches items by `slug`, so it is safe to run again: it never creates
duplicates, never deletes anything and only touches the `services`, `projects` and
`blogs` collections. New items are created as published; re-seeding doesn't re-publish
an item that was unpublished later.

Services are managed in the admin panel, so for services the seed is **insert-only**: it
adds services that are missing and never overwrites an existing one (admin edits are
kept). Projects and blogs are still upserted from the static files.

| Method | Endpoint                  | Returns                                   |
| ------ | ------------------------- | ----------------------------------------- |
| `GET`  | `/api/services`           | Published services (card fields), in order |
| `GET`  | `/api/services/:slug`     | One published service                      |
| `GET`  | `/api/projects`           | Published projects (card fields), in order |
| `GET`  | `/api/projects/:slug`     | One published project                      |
| `GET`  | `/api/blogs`              | Published articles (card fields), in order |
| `GET`  | `/api/blogs/:slug`        | One published article                      |

Responses are `{ "success": true, "data": ... }`; an unknown or unpublished slug returns
`404 { "success": false, "message": "Service not found" }` (or Project / Article).

## Admin

A single admin signs in at `/admin/login` and lands on `/admin/dashboard`. There is no
public signup.

**Setup**

1. Set `ADMIN_AUTH_SECRET` in `server/.env` (at least 32 random characters):
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
2. Create the admin (or reset its password) from `server/`:
   `npm run create-admin`. It shows the target database and asks you to type its name
   to confirm, then asks for the email (default `ADMIN_EMAIL`) and the password twice
   without echoing it. Passwords need at least 12 characters. Only one admin account
   can exist.

**How it works**

- Passwords are stored as bcrypt hashes (cost 12).
- Login sets `technova_admin`: a signed JWT (HS256, 8 hours) holding only the admin id
  and a session version, in an `httpOnly`, `SameSite=Strict` cookie limited to
  `/api/admin`. It is `Secure` over HTTPS and always when `NODE_ENV=production`.
- Logout clears the cookie and bumps the session version, so old tokens stop working.
  Resetting the password does the same.
- Failed logins are limited to 5 per visitor IP and 20 in total per 15 minutes.
- `requireAdmin` (server/middleware/requireAdmin.js) protects admin APIs and returns
  JSON 401 when there is no valid session.
- The browser always calls `/api/admin` on the site's own origin: the Vite dev/preview
  proxy forwards it to `VITE_API_URL` locally, and the Vercel rewrite in
  `client/vercel.json` forwards it to Render in production. That keeps the cookie
  first-party (Safari and Firefox block third-party cookies), and CORS never needs
  credentials. The public API is still called directly at `VITE_API_URL`.
- In production, set the same `ADMIN_PROXY_SECRET` on Render and Vercel. The Vercel
  route sets it as the `x-technova-proxy-secret` header (a transform in `vercel.json`),
  and the API answers `403` to admin requests without it, so nobody can reach the admin
  API around Vercel. Only for those verified requests is the first `X-Forwarded-For`
  entry (written by Vercel) used as the visitor IP for login limits; otherwise `req.ip`.
  Leave it unset locally.

| Method | Endpoint               | Auth     |
| ------ | ---------------------- | -------- |
| `POST` | `/api/admin/login`     | Public   |
| `POST` | `/api/admin/logout`    | Public   |
| `GET`  | `/api/admin/me`        | Admin    |
| `GET`  | `/api/admin/dashboard` | Admin    |

**Services (admin)**

| Method  | Endpoint                             | Does                                                         |
| ------- | ------------------------------------ | ------------------------------------------------------------ |
| `GET`   | `/api/admin/services`                | List in site order; `?page=` (max 1000), `limit=` (max 50), `published=true\|false`, `q=` (title, slug, summary; max 100 characters, no control characters) |
| `POST`  | `/api/admin/services`                | Create; always starts unpublished                            |
| `GET`   | `/api/admin/services/:id`            | One service                                                  |
| `PATCH` | `/api/admin/services/:id`            | Update content fields (`title`, `icon`, `summary`, `shortDescription`, `description`, `features`, `technologies`, `whyChoose`, `process`, `benefits`, `order`) |
| `PATCH` | `/api/admin/services/:id/publish`    | Body exactly `{ "published": true }` or `{ "published": false }` |

- The slug is set when a service is created and cannot be changed (it is the public URL
  and projects, enquiries and site links refer to it). It must be lowercase words joined
  by single hyphens (max 100 characters). A duplicate slug returns `409`, and `other` is
  reserved (it is the contact form's built-in choice).
- There is no delete: unpublish a service to hide it from the site.
- Field limits: `title` required, max 120 characters; `icon` max 16; `summary` and
  `shortDescription` max 300; `description` max 5000; `features`, `technologies`,
  `whyChoose` and `benefits` up to 30 non-empty items of max 200 characters; `process`
  up to 20 steps of `{ "title", "description" }` (title max 120, description max 1000);
  `order` a whole number from 0 to 10000 (defaults to 0).
- Duplicate items in a list, or duplicate process step titles, are rejected (compared
  ignoring case, extra spaces and surrounding whitespace); values are stored as sent,
  only trimmed.
- Unknown or internal fields (`_id`, timestamps, `published` outside the publish
  endpoint, `slug` on update, `__proto__`, `constructor`, `prototype`) are rejected with
  `400`, as are invalid values and updates with no fields; malformed ids return `400`
  and unknown ids `404`.

## API

### `POST /api/enquiries`

Request body:

```json
{
  "name": "Asha Patel",
  "email": "asha@example.com",
  "phone": "+91 98765 43210",
  "company": "Clinic Co",
  "service": "web-development",
  "project": "company-website",
  "message": "We need a new website for our clinic."
}
```

`company` and `project` are optional. `service` must be the slug of a published service (from the `services` collection) or `other`. `message` needs at least 20 characters.

| Status | Meaning                                                     |
| ------ | ----------------------------------------------------------- |
| `201`  | Enquiry saved (status `new`)                                |
| `200`  | Same email + message within 10 minutes, not saved again     |
| `400`  | Invalid fields; `errors` maps each field to a message       |
| `429`  | Too many requests                                           |
| `500`  | Server or database error                                    |

Run the backend tests with `npm test` in `server/`. The tests that use MongoDB need a
throwaway database whose name ends in `_test`; without `TEST_MONGO_URI` they are skipped:

```bash
TEST_MONGO_URI=mongodb://127.0.0.1:27017/technova_test npm test
```

Database safety in the tests:

- Every test file that uses MongoDB reads the database name from `TEST_MONGO_URI` and
  refuses to run **before connecting** unless it ends in `_test` (for example
  `technova`, `technova-dev` or a URI without a database are refused). After
  connecting it checks the connected database is that same one, and seeding/cleanup
  only runs after both checks pass.
- The test API server is started with the same check, and with `DOTENV_OVERRIDE` and
  `DOTENV_CONFIG_OVERRIDE` forced to `false`, so `server/.env` can never replace the
  test database.
- `tests/testDbSafety.test.js` (needs no database) proves this: it runs every database
  test file with production-like URIs and fails if any of them connects, writes or
  deletes.


### `POST /api/contact`

Request body:

```json
{
  "name": "John Doe",
  "email": "john@example.com",
  "subject": "New project",
  "message": "I would like to discuss a website."
}
```

| Status | Meaning                                   |
| ------ | ----------------------------------------- |
| `201`  | Message saved                             |
| `400`  | Missing, invalid or too-long fields       |
| `429`  | Too many requests                         |
| `500`  | Server or database error                  |
