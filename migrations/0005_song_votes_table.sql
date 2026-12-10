CREATE TABLE IF NOT EXISTS song_votes (
  song_id TEXT NOT NULL,
  voter TEXT NOT NULL,
  vote INTEGER NOT NULL,
  PRIMARY KEY (song_id, voter)
);
