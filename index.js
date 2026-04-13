import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import methodOverride from "method-override";
import axios from "axios";
import pg from "pg";
import "dotenv/config";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
});

db.on("error", (err) => {
    console.error("PostgreSQL client error:", err);
});

// Open Library read-only JSON API (no API key). Used to suggest metadata and cover ids when adding a book.
const OPEN_LIBRARY_SEARCH = "https://openlibrary.org/search.json";

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Parse HTML form bodies and allow PUT/DELETE from forms via ?_method=
app.use(express.urlencoded({ extended: true }));
app.use(methodOverride("_method"));
app.use(express.static(path.join(__dirname, "public")));


// Build a medium-sized cover URL for display. Falls back to ISBN-based URL when we only have ISBN.

function coverUrlForBook(book) {
    if (book.open_library_cover_id) {
        return `https://covers.openlibrary.org/b/id/${book.open_library_cover_id}-M.jpg`;
    }
    const isbn = (book.isbn || "").replace(/-/g, "");
    if (isbn.length >= 10) {
        return `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg`;
    }
    return null;
}


// Map DB rows to view models with a ready-to-use cover URL (or null).

function hydrateBooks(rows) {
    return rows.map((row) => ({
        ...row,
        coverUrl: coverUrlForBook(row),
    }));
}


// Whitelist sort options to avoid SQL injection in ORDER BY.

function orderClause(sort, order) {
    const dir = order === "asc" ? "ASC" : "DESC";
    switch (sort) {
        case "title":
            return `LOWER(title) ${dir}, id ${dir}`;
        case "rating":
            // NULLS LAST so unrated books sink to the bottom when sorting by rating desc
            return `rating ${dir} NULLS LAST, date_finished DESC, id DESC`;
        case "date_finished":
        default:
            return `date_finished ${dir}, id ${dir}`;
    }
}

function parseRating(value) {
    if (value === "" || value === undefined || value === null) return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 5) return undefined;
    return n;
}

// Pages: list

app.get("/", async (req, res) => {
    const sort = ["rating", "title", "date_finished"].includes(req.query.sort)
        ? req.query.sort
        : "date_finished";
    const order = req.query.order === "asc" ? "asc" : "desc";

    try {
        const sql = `
            SELECT id, title, author, isbn, open_library_cover_id, rating, notes, date_finished, created_at, updated_at
            FROM books
            ORDER BY ${orderClause(sort, order)}
        `;
        const { rows } = await db.query(sql);
        res.render("index", {
            books: hydrateBooks(rows),
            sort,
            order,
            error: req.query.error || null,
        });
    } catch (err) {
        console.error("Failed to load books:", err);
        res.status(500).render("error", {
            title: "Database error",
            message:
                "Could not load your reading list. Check DATABASE_URL and that the schema has been applied.",
        });
    }
});

// Pages: new / edit forms

app.get("/books/new", (req, res) => {
        res.render("book-form", {
            book: null,
            error: req.query.error || null,
            formAction: "/books",
            formMethod: "post",
            useMethodOverride: false,
            heading: "Add a book",
        });
});

app.get("/books/:id/edit", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
        return res.status(400).render("error", { title: "Bad request", message: "Invalid book id." });
    }
    try {
        const { rows } = await db.query(
            `SELECT id, title, author, isbn, open_library_cover_id, rating, notes, date_finished FROM books WHERE id = $1`,
            [id]
        );
        if (!rows.length) {
            return res.status(404).render("error", { title: "Not found", message: "That book is not in your list." });
        }
        res.render("book-form", {
            book: rows[0],
            error: req.query.error || null,
            formAction: `/books/${id}`,
            formMethod: "post",
            useMethodOverride: true,
            heading: "Edit book",
        });
    } catch (err) {
        console.error("Failed to load book for edit:", err);
        res.status(500).render("error", {
            title: "Database error",
            message: "Could not load this entry.",
        });
    }
});

// CRUD: create

app.post("/books", async (req, res) => {
    const title = (req.body.title || "").trim();
    const author = (req.body.author || "").trim();
    const isbn = (req.body.isbn || "").trim().replace(/-/g, "") || null;
    const notes = (req.body.notes || "").trim();
    const date_finished = req.body.date_finished || null;
    const rating = parseRating(req.body.rating);
    let open_library_cover_id =
        req.body.open_library_cover_id === "" || req.body.open_library_cover_id === undefined
            ? null
            : Number(req.body.open_library_cover_id);

    if (!title) {
        return res.redirect(`/books/new?error=${encodeURIComponent("Title is required.")}`);
    }
    if (rating === undefined) {
        return res.redirect(`/books/new?error=${encodeURIComponent("Rating must be 1–5 or left empty.")}`);
    }
    if (!Number.isFinite(open_library_cover_id)) open_library_cover_id = null;

    try {
        await db.query(
            `INSERT INTO books (title, author, isbn, open_library_cover_id, rating, notes, date_finished)
             VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::date, CURRENT_DATE))`,
            [title, author, isbn, open_library_cover_id, rating, notes, date_finished]
        );
        res.redirect("/");
    } catch (err) {
        console.error("Insert book failed:", err);
        res.redirect(`/books/new?error=${encodeURIComponent("Could not save the book. Try again.")}`);
    }
});

// CRUD: update

app.put("/books/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
        return res.status(400).render("error", { title: "Bad request", message: "Invalid book id." });
    }

    const title = (req.body.title || "").trim();
    const author = (req.body.author || "").trim();
    const isbn = (req.body.isbn || "").trim().replace(/-/g, "") || null;
    const notes = (req.body.notes || "").trim();
    const date_finished = req.body.date_finished || null;
    const rating = parseRating(req.body.rating);
    let open_library_cover_id =
        req.body.open_library_cover_id === "" || req.body.open_library_cover_id === undefined
            ? null
            : Number(req.body.open_library_cover_id);

    if (!title) {
        return res.redirect(`/books/${id}/edit?error=${encodeURIComponent("Title is required.")}`);
    }
    if (rating === undefined) {
        return res.redirect(
            `/books/${id}/edit?error=${encodeURIComponent("Rating must be 1–5 or left empty.")}`
        );
    }
    if (!Number.isFinite(open_library_cover_id)) open_library_cover_id = null;

    try {
        const result = await db.query(
            `UPDATE books SET
                title = $1,
                author = $2,
                isbn = $3,
                open_library_cover_id = $4,
                rating = $5,
                notes = $6,
                date_finished = COALESCE($7::date, date_finished),
                updated_at = NOW()
            WHERE id = $8`,
            [title, author, isbn, open_library_cover_id, rating, notes, date_finished, id]
        );
        if (result.rowCount === 0) {
            return res.status(404).render("error", { title: "Not found", message: "That book is not in your list." });
        }
        res.redirect("/");
    } catch (err) {
        console.error("Update book failed:", err);
        res.redirect(`/books/${id}/edit?error=${encodeURIComponent("Could not update the book.")}`);
    }
});

// CRUD: delete
app.post("/books/:id/delete", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
        return res.status(400).render("error", { title: "Bad request", message: "Invalid book id." });
    }
    try {
        await db.query("DELETE FROM books WHERE id = $1", [id]);
        res.redirect("/");
    } catch (err) {
        console.error("Delete book failed:", err);
        res.redirect(`/?error=${encodeURIComponent("Could not delete that entry.")}`);
    }
});


// GET endpoint that calls Open Library: search by query string.
// Frontend uses this from the add/edit form to pick a cover / ISBN without leaving the page.

app.get("/api/openlibrary/search", async (req, res) => {
    const q = (req.query.q || "").trim();
    if (!q || q.length < 2) {
        return res.status(400).json({ error: "Query must be at least 2 characters." });
    }

    try {
        const { data } = await axios.get(OPEN_LIBRARY_SEARCH, {
            params: { q, limit: 12 },
            timeout: 10000,
            validateStatus: (s) => s < 500,
        });

        if (!data || !Array.isArray(data.docs)) {
            console.error("Open Library unexpected shape:", data);
            return res.status(502).json({ error: "Unexpected response from Open Library." });
        }

        const results = data.docs.map((doc) => ({
            title: doc.title || "",
            author_name: Array.isArray(doc.author_name) ? doc.author_name[0] : doc.author_name || "",
            isbn: Array.isArray(doc.isbn) ? doc.isbn[0] : doc.isbn || null,
            cover_i: doc.cover_i ?? null,
            first_publish_year: doc.first_publish_year ?? null,
        }));

        res.json({ results });
    } catch (err) {
        console.error("Open Library search failed:", err.message);
        const status = err.response?.status;
        const userMsg =
            status === 429
                ? "Open Library rate-limited the request. Try again in a moment."
                : "Could not reach Open Library. Check your network connection.";
        res.status(502).json({ error: userMsg });
    }
});

app.use((req, res) => {
    res.status(404).render("error", { title: "Not found", message: "No page at that URL." });
});

db.connect()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`Reading list app: http://localhost:${PORT}`);
        });
    })
    .catch((err) => {
        console.error("Could not connect to PostgreSQL:", err.message);
        process.exit(1);
    });
