CREATE TABLE IF NOT EXISTS song_favorites (
  song_id TEXT NOT NULL,
  voter TEXT NOT NULL,
  PRIMARY KEY (song_id, voter)
);
