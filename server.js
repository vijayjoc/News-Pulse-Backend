import express from "express";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import User from "./src/User.js";
import Bookmark from "./src/Bookmark.js";
const fallbackNews = JSON.parse(
  readFileSync(new URL("./data/news.json", import.meta.url), "utf8")
);

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5001;
const GNEWS_BASE_URL = "https://gnews.io/api/v4";

app.use(cors({ origin: process.env.CLIENT_URL || "http://localhost:5174" }));
app.use(express.json());

function authenticate(req, res, next) {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ message: "Sign in required." });
  }
}

function mapArticle(article, category) {
  return {
    id: article.url || article.id,
    title: article.title,
    description: article.description || "",
    image: article.image || "",
    url: article.url || "",
    source: article.source?.name || article.source || "Unknown source",
    publishedAt: article.publishedAt || "",
    category: article.category || category
  };
}

function getFallbackNews(query, category) {
  const normalizedQuery = query.toLowerCase();

  return fallbackNews.filter((article) => {
    const matchesQuery =
      !normalizedQuery ||
      `${article.title} ${article.description} ${article.category}`
        .toLowerCase()
        .includes(normalizedQuery);

    const matchesCategory =
      category === "general" || article.category === category;

    return matchesQuery && matchesCategory;
  });
}

async function fetchGNews(query, category, country) {
  if (!process.env.GNEWS_API_KEY) {
    throw new Error("GNEWS_API_KEY is not configured.");
  }

  const useHeadlines = !query && category !== "general";
  const endpoint = useHeadlines ? "top-headlines" : "search";
  const url = new URL(`${GNEWS_BASE_URL}/${endpoint}`);

  url.searchParams.set("lang", "en");
  url.searchParams.set("max", "10");
  url.searchParams.set("apikey", process.env.GNEWS_API_KEY);

  if (useHeadlines) {
    url.searchParams.set("category", category);
    url.searchParams.set("country", country);
  } else {
    url.searchParams.set("q", query || "world");
    url.searchParams.set("country", country);
  }

  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.errors?.[0] || `GNews returned ${response.status}`);
  }

  return (data.articles || []).map((article) => mapArticle(article, category));
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "NewsPulse API" });
});

app.get("/api/news", async (req, res) => {
  const query = String(req.query.q || "").trim();
  const category = String(req.query.category || "general").toLowerCase();
  const country = String(req.query.country || "in").toLowerCase();

  try {
    const articles = await fetchGNews(query, category, country);
    return res.json({
      articles,
      source: "api",
      message: "Showing articles from GNews."
    });
  } catch (error) {
    console.error("GNews unavailable; using local fallback:", error.message);
    const articles = getFallbackNews(query, category);

    return res.json({
      articles,
      source: "fallback",
      message: "GNews is unavailable. Showing local sample stories."
    });
  }
});

app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name?.trim() || !email?.trim() || !password || password.length < 6) {
      return res.status(400).json({
        message: "Complete all fields. Password must contain at least 6 characters."
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (await User.findOne({ email: normalizedEmail })) {
      return res.status(409).json({ message: "Email already registered." });
    }

    const user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      password: await bcrypt.hash(password, 12)
    });

    const token = jwt.sign(
      { id: user._id, name: user.name },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.status(201).json({
      token,
      user: { name: user.name, email: user.email }
    });
  } catch (error) {
    console.error("Registration error:", error.message);
    return res.status(500).json({ message: "Registration failed." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const user = await User.findOne({ email });
    const passwordMatches =
      user && await bcrypt.compare(req.body.password || "", user.password);

    if (!passwordMatches) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const token = jwt.sign(
      { id: user._id, name: user.name },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.json({
      token,
      user: { name: user.name, email: user.email }
    });
  } catch (error) {
    console.error("Login error:", error.message);
    return res.status(500).json({ message: "Login failed." });
  }
});

app.get("/api/bookmarks", authenticate, async (req, res) => {
  try {
    const bookmarks = await Bookmark.find({ user: req.user.id }).sort({
      createdAt: -1
    });
    return res.json(bookmarks);
  } catch (error) {
    console.error("Bookmark retrieval error:", error.message);
    return res.status(500).json({ message: "Could not load bookmarks." });
  }
});

app.post("/api/bookmarks", authenticate, async (req, res) => {
  try {
    const bookmark = await Bookmark.findOneAndUpdate(
      { user: req.user.id, articleId: req.body.articleId },
      { ...req.body, user: req.user.id },
      { upsert: true, new: true, runValidators: true }
    );

    return res.status(201).json(bookmark);
  } catch (error) {
    console.error("Bookmark save error:", error.message);
    return res.status(400).json({ message: "Could not save story." });
  }
});

app.delete("/api/bookmarks/:id", authenticate, async (req, res) => {
  try {
    await Bookmark.findOneAndDelete({
      _id: req.params.id,
      user: req.user.id
    });
    return res.json({ message: "Bookmark removed." });
  } catch (error) {
    console.error("Bookmark removal error:", error.message);
    return res.status(400).json({ message: "Could not remove bookmark." });
  }
});

async function startServer() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    app.listen(PORT, () => {
      console.log(`NewsPulse API is running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    process.exit(1);
  }
}

startServer();
