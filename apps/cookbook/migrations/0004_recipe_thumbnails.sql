CREATE TABLE recipe_thumbnails (
  recipe_id INTEGER PRIMARY KEY REFERENCES recipes(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  content_type TEXT NOT NULL,
  image BLOB NOT NULL
) STRICT;
