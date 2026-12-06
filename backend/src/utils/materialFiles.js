// Several files in one Learning Material (migration 043).
//
// learning_materials.filename / original_name / file_hash keep the FIRST
// file of a material, exactly as before, so every existing reader keeps
// working; learning_material_files holds every file of a material that has
// several (including the first one). A material with no rows there is an
// older single-file material.

const MAX_MATERIAL_FILES = 10;

/**
 * Adds `files` ([{ id, filename, originalName, sizeBytes }], in upload
 * order) to each API material object (must carry id, filename,
 * originalName). One query for the whole list.
 */
async function attachMaterialFiles(db, materials) {
  const ids = materials.filter((m) => m && m.id != null).map((m) => Number(m.id));
  const byMaterial = new Map();
  if (ids.length) {
    const { rows } = await db.query(
      "SELECT id, material_id, filename, original_name, size_bytes FROM learning_material_files WHERE material_id IN (?) ORDER BY material_id, sort_order, id",
      [ids]
    );
    for (const r of rows) {
      const k = Number(r.material_id);
      if (!byMaterial.has(k)) byMaterial.set(k, []);
      byMaterial.get(k).push({ id: r.id, filename: r.filename, originalName: r.original_name, sizeBytes: r.size_bytes != null ? Number(r.size_bytes) : null });
    }
  }
  for (const m of materials) {
    if (!m) continue;
    const list = byMaterial.get(Number(m.id));
    m.files = list && list.length ? list : m.filename ? [{ id: null, filename: m.filename, originalName: m.originalName || m.filename, sizeBytes: null }] : [];
  }
  return materials;
}

/** Every stored filename of one material (main + extra), for deletion. */
async function materialFilenames(db, material) {
  const names = new Set();
  if (material.filename) names.add(material.filename);
  const { rows } = await db.query("SELECT filename FROM learning_material_files WHERE material_id = ?", [material.id]);
  rows.forEach((r) => names.add(r.filename));
  return [...names];
}

module.exports = { MAX_MATERIAL_FILES, attachMaterialFiles, materialFilenames };
