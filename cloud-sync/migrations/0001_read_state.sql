CREATE TABLE read_state (
  account TEXT NOT NULL,
  story_id INTEGER NOT NULL,
  read INTEGER NOT NULL CHECK (read IN (0, 1)),
  PRIMARY KEY (account, story_id)
) WITHOUT ROWID;
