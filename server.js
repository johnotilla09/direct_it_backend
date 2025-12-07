require("dotenv").config();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const { createClient } = require("@supabase/supabase-js");
const { fileTypeFromBuffer } = require("file-type");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());
app.use(helmet());

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY
);

// Rate limits
app.use("/api/", rateLimit({ windowMs: 15 * 60 * 1000, max: 200 }));

// ======================
//  FILE UPLOAD HANDLING
// ======================
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
});

const allowedMimeTypes = [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];

// Normalize CSV/JSON/array fields
const normalizeArray = (value) => {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return value
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
    }
};

// Normalize abstract record
const normalizeRecord = (record) => ({
    id: record.id,
    title: record.title,
    authors: normalizeArray(record.authors),
    university: record.university,
    department: record.department,
    year: record.year,
    abstract: record.abstract,
    degree: record.degree,
    available: Boolean(record.available),
    citations: record.citations,
    language: record.language,
    advisor: record.advisor,
    semester: record.semester,
    fileUrl: record.file_path,
    fileName: record.file_name,
    createdAt: record.created_at,
    keywords: normalizeArray(record.keywords),
});

// ================================
//        GET ALL ABSTRACTS
// ================================
app.get("/api/abstracts", async (req, res) => {
    const { data, error } = await supabase
        .from("abstracts")
        .select("*")
        .order("created_at", { ascending: true });

    if (error)
        return res.status(500).json({ message: "Unable to fetch abstracts." });

    res.json(data.map(normalizeRecord));
});

// ================================
//        GET ALL ABSTRACTS
// ================================
app.delete("/api/abstracts/:id", async (req, res) => {
    const { id } = req.params;
    const { full_name, student_number } = req.body || {};

    if (!full_name || !student_number) {
        return res.status(400).json({
            message: "Full name and student number are required.",
        });
    }

    try {
        // 1. Look up abstract
        const { data: abstractData, error: lookupErr } = await supabase
            .from("abstracts")
            .select("id, file_path, user_id, file_name")
            .eq("id", id)
            .single();

        if (lookupErr) {
            return res.status(404).json({ message: "Abstract not found." });
        }

        const { file_path, user_id, file_name } = abstractData;

        // 2. Verify user
        const { data: userData, error: userError } = await supabase
            .from("users")
            .select("id")
            .eq("id", user_id)
            .eq("full_name", full_name)
            .eq("student_number", student_number)
            .single();

        if (userError || !userData) {
            return res.status(403).json({
                message: "Invalid full name or student number.",
            });
        }

        // 3. Delete from abstracts table
        const { error: deleteErr } = await supabase
            .from("abstracts")
            .delete()
            .eq("id", id);

        if (deleteErr) {
            return res.status(500).json({
                message: "Unable to delete abstract.",
            });
        }

        // 4. Delete file from Supabase Storage
        if (file_path && file_name) {
            // Extract storage path (ex: "abstracts/filename.pdf")
            const storagePath = file_path.split("/").slice(-2).join("/");

            await supabase.storage.from("abstracts").remove([storagePath]);
        }

        return res.json({
            message: "🗑️ Abstract deleted successfully.",
        });
    } catch (err) {
        console.error("❌ DELETE ERROR:", err.message);
        return res.status(500).json({ message: "Unable to delete abstract." });
    }
});

// ================================
//         VERIFY USER
// ================================
app.post("/api/abstracts/:id/verify", async (req, res) => {
    const { id } = req.params;
    const { full_name, student_number } = req.body;

    const { data, error } = await supabase
        .from("abstracts")
        .select("users!inner(id, full_name, student_number)")
        .eq("id", id)
        .eq("users.full_name", full_name)
        .eq("users.student_number", student_number);

    if (error || !data.length) return res.status(403).json({ message: error });

    res.json({ ok: true });
});

// ================================
//         CREATE ABSTRACT
// ================================
app.post("/api/abstracts", upload.single("file"), async (req, res) => {
    if (!req.file)
        return res.status(400).json({ message: "File is required." });

    const fileBuffer = req.file.buffer;
    const ft = await fileTypeFromBuffer(fileBuffer);

    if (!ft || !["pdf", "doc", "docx"].includes(ft.ext))
        return res.status(400).json({ message: "Invalid file format." });

    const {
        full_name,
        student_number,
        title,
        abstract,
        degree,
        university,
        department,
        year,
        semester,
        advisor,
        language,
        available,
        citations,
        authors,
        keywords,
    } = req.body;

    // 1. Insert user
    const { data: userData, error: userError } = await supabase
        .from("users")
        .insert({
            full_name,
            student_number,
        })
        .select()
        .single();

    if (userError) return res.status(500).json({ message: userError.message });

    // 2. Upload file to supabase storage
    const fileName = `${Date.now()}-${req.file.originalname.replace(
        /\s+/g,
        "_"
    )}`;
    const uploadPath = `abstracts/${fileName}`;

    const { error: uploadError } = await supabase.storage
        .from("abstracts")
        .upload(uploadPath, fileBuffer, {
            contentType: req.file.mimetype,
        });

    if (uploadError) return res.status(500).json({ message: uploadError });

    const { data: fileUrl } = supabase.storage
        .from("abstracts")
        .getPublicUrl(uploadPath);

    // 3. Insert abstract
    const { data: absData, error: absErr } = await supabase
        .from("abstracts")
        .insert({
            user_id: userData.id,
            title,
            authors: JSON.stringify(normalizeArray(authors)),
            keywords: JSON.stringify(normalizeArray(keywords)),
            university,
            department,
            year,
            abstract,
            degree,
            available: available === "false" ? 0 : 1,
            citations,
            language,
            advisor,
            semester,
            file_path: fileUrl.publicUrl,
            file_name: req.file.originalname,
        })
        .select()
        .single();

    if (absErr)
        return res.status(500).json({ message: "Could not save abstract." });

    res.status(201).json({
        message: "Abstract stored successfully!",
        capstone: normalizeRecord(absData),
    });
});

// ================================
//           Update ABSTRACT
// ================================
app.put("/api/abstracts/:id", upload.single("file"), async (req, res) => {
    const abstractId = req.params.id;

    const {
        title,
        abstract,
        degree,
        university,
        department,
        year,
        semester,
        advisor,
        language,
        available,
        citations,
        authors,
        keywords,
    } = req.body;

    let fileUrl = null;
    let fileName = null;

    // If a new file is uploaded, validate & upload
    if (req.file) {
        const fileBuffer = req.file.buffer;
        const ft = await fileTypeFromBuffer(fileBuffer);

        if (!ft || !["pdf", "doc", "docx"].includes(ft.ext)) {
            return res.status(400).json({ message: "Invalid file format." });
        }

        // Prepare file name & path
        fileName = `${Date.now()}-${req.file.originalname.replace(
            /\s+/g,
            "_"
        )}`;
        const uploadPath = `abstracts/${fileName}`;

        // Upload to Supabase Storage
        const { error: uploadError } = await supabase.storage
            .from("abstracts")
            .upload(uploadPath, fileBuffer, {
                contentType: req.file.mimetype,
                upsert: true, // allows overwriting existing file
            });

        if (uploadError) {
            return res.status(500).json({ message: uploadError.message });
        }

        fileUrl = supabase.storage.from("abstracts").getPublicUrl(uploadPath)
            .data.publicUrl;
    }

    // Build update payload dynamically (only update fields provided)
    const updateData = {
        title,
        authors: authors ? JSON.stringify(normalizeArray(authors)) : undefined,
        keywords: JSON.stringify(normalizeArray(keywords)),
        university,
        department,
        year,
        abstract,
        degree,
        available: available === "false" ? 0 : 1,
        citations,
        language,
        advisor,
        semester,
    };

    // Add file fields only if new file uploaded
    if (fileUrl) {
        updateData.file_path = fileUrl;
        updateData.file_name = req.file.originalname;
    }

    // Run Supabase update
    const { data, error } = await supabase
        .from("abstracts")
        .update(updateData)
        .eq("id", abstractId)
        .select()
        .single();

    if (error) {
        return res.status(500).json({ message: error });
    }

    res.status(200).json({
        message: "Abstract updated successfully!",
        abstract: normalizeRecord(data),
    });
});

// ================================
//           COMMENTS API
// ================================
app.get("/api/comments", async (req, res) => {
    const { projectId } = req.query;

    const query = supabase.from("comments").select("*");

    if (projectId) query.eq("abstract_id", projectId);

    const { data, error } = await query.order("timestamp", {
        ascending: false,
    });

    if (error)
        return res.status(500).json({ message: "Unable to fetch comments." });

    res.json(data);
});

app.post("/api/comments", async (req, res) => {
    const { abstract_id, author, role, content } = req.body;

    const { data, error } = await supabase
        .from("comments")
        .insert({
            abstract_id,
            author,
            role,
            content,
        })
        .select()
        .single();

    if (error)
        return res.status(500).json({ message: "Unable to create comment." });

    res.status(201).json(data);
});

// ================================
//         REPLIES API
// ================================
app.get("/api/comments/:id/replies", async (req, res) => {
    const { id } = req.params;

    const { data, error } = await supabase
        .from("replies")
        .select("*")
        .eq("comment_id", id)
        .order("timestamp", { ascending: false });

    if (error)
        return res.status(500).json({ message: "Unable to fetch replies." });

    res.json(data);
});

app.post("/api/comments/:id/replies", async (req, res) => {
    const { id } = req.params;
    const { author, role, content, parent_reply_id = null } = req.body;

    const { data, error } = await supabase
        .from("replies")
        .insert({
            comment_id: id,
            parent_reply_id,
            author,
            role,
            content,
        })
        .select()
        .single();

    if (error)
        return res.status(500).json({ message: "Unable to create reply." });

    res.status(201).json(data);
});

// ======================
//        SERVER RUN
// ======================
const port = process.env.PORT || 5000;
app.listen(port, () => console.log(`🚀 Server running on port ${port}`));
