CREATE TABLE expenses (
  message_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expense_date TEXT NOT NULL,
  item TEXT NOT NULL,
  category TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 9007199254740991),
  posted_at TEXT NOT NULL,
  source_edited_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (message_id, line_number)
) STRICT;

CREATE INDEX expenses_active_by_date ON expenses (expense_date) WHERE deleted_at IS NULL;
