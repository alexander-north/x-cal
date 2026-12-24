-- Events marked private in Google are now always copied as Busy. Earlier
-- releases did not record visibility, so check each connected calendar once.
-- The scheduler does this in bounded pages; the migration contacts nothing.
ALTER TABLE accounts ADD COLUMN private_scan TEXT;
UPDATE accounts SET private_scan='{}';
