# Migration 043: Several files in one Learning Material

A Learning Material (or Trainer Space item) can now hold **up to 10 files** under one title, for example the photos of a workshop day plus its handout. This migration only adds one new table. No existing row is changed.

## Files
- `043_learning_material_files.sql`: the migration, using `DATABASE()`.
- `043_learning_material_files.phpmyadmin.sql`: qualified with `u340416395_reframe_mhs`, and safe to re-run.
- `043_learning_material_files.rollback.sql`: drops the table. Each material keeps only its first file.

## Apply order
1. Take a backup.
2. Run STEP 0.
3. Run STEP 1.
4. Run STEP 2. It must show `table_exists = 1` and `files = 0`, and the materials count must be unchanged.
5. **Only then** deploy the code. The code reads this table on every materials list and on every material file download.

## Design
| | |
|---|---|
| `learning_material_files` | One row per file of a material that has **several** files: `material_id` (FK, CASCADE), `filename` (UNIQUE), `original_name`, `size_bytes`, `file_hash`, `sort_order` (upload order), `uploaded_by`. |
| `learning_materials.filename` | Still holds the material's **first** file, so every existing screen, link, calendar entry and report keeps working unchanged. |
| A material with one file | No rows in the new table, exactly as before. |

- **Permissions:** `routes/files.js` resolves each file to its material and applies **exactly the same rules** as for the material's main file. A trainee gets 403 on every file of a "trainers only" item, and another Group gets 403 on every file.
- **Upload:** `POST /api/supervisor/materials` accepts `files` (up to 10) and the old single `file` field. Every file's real content is checked before anything is saved, and one bad file refuses the whole material. The material row and all its file rows are written in one transaction. A retry with the same idempotency key returns the same material, and the files from the retry are removed.
- **Delete:** removes the material, its file rows (CASCADE) and every file on disk.
- **Views:** these all list `files`:
  - the ToT/Master Trainer list
  - the trainee feed
  - the Master Trainer overview
  - Trainer Space

  The preview has a file switcher with thumbnails, Previous/Next, and "Download this file". A row with several files shows "N files" instead of a single Download.

## Applied where
- Local development database (`reframe_dev`): applied and verified on 2026-12-05.
- Production: **not applied.**
