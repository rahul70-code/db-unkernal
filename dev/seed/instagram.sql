-- Synthetic Instagram-like sample data, about 10-15 MB. Entirely generated: no real people.
-- MIT licensed with the rest of this repository. The same seed gives the same data.
SELECT setseed(0.42);
CREATE SCHEMA instagram;
SET search_path = instagram;

CREATE TABLE users (
  id          int PRIMARY KEY,
  username    text NOT NULL UNIQUE,
  full_name   text NOT NULL,
  email       text NOT NULL,
  bio         text,
  country     text NOT NULL,
  is_verified boolean NOT NULL,
  is_private  boolean NOT NULL,
  created_at  timestamptz NOT NULL
);
CREATE TABLE posts (
  id         int PRIMARY KEY,
  user_id    int NOT NULL REFERENCES users,
  media_type text NOT NULL CHECK (media_type IN ('photo', 'video', 'reel', 'carousel')),
  image_url  text NOT NULL,
  caption    text,
  location   text,
  created_at timestamptz NOT NULL
);
CREATE TABLE comments (
  id         int PRIMARY KEY,
  post_id    int NOT NULL REFERENCES posts,
  user_id    int NOT NULL REFERENCES users,
  body       text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE likes (
  user_id    int NOT NULL REFERENCES users,
  post_id    int NOT NULL REFERENCES posts,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, post_id)
);
CREATE TABLE follows (
  follower_id int NOT NULL REFERENCES users,
  followee_id int NOT NULL REFERENCES users,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);
CREATE TABLE hashtags (
  id   int PRIMARY KEY,
  name text NOT NULL UNIQUE
);
CREATE TABLE post_hashtags (
  post_id    int NOT NULL REFERENCES posts,
  hashtag_id int NOT NULL REFERENCES hashtags,
  PRIMARY KEY (post_id, hashtag_id)
);

INSERT INTO users
SELECT g,
  lower(f) || '_' || lower(l) || g,
  f || ' ' || l,
  'user' || g || '@example.com',
  (ARRAY['coffee first','travel and food','building things','photographer','runner | reader', NULL])[1 + floor(random() * 6)::int],
  (ARRAY['India','United States','Brazil','Indonesia','Germany','Japan','Nigeria','United Kingdom'])[1 + floor(random() * 8)::int],
  random() < 0.04,
  random() < 0.25,
  timestamptz '2021-01-01' + random() * interval '1500 days'
FROM (
  SELECT g,
    (ARRAY['Aarav','Diya','Liam','Emma','Noah','Mia','Kenji','Sofia','Chidi','Lucas','Anya','Omar'])[1 + floor(random() * 12)::int] AS f,
    (ARRAY['Sharma','Patel','Smith','Garcia','Tanaka','Okafor','Silva','Muller','Khan','Brown'])[1 + floor(random() * 10)::int] AS l
  FROM generate_series(1, 3000) g
) names;

INSERT INTO posts
SELECT g,
  1 + floor(power(random(), 2) * 3000)::int,
  (ARRAY['photo','photo','photo','video','reel','carousel'])[1 + floor(random() * 6)::int],
  'https://example.com/media/' || md5(g::text) || '.jpg',
  (ARRAY['Golden hour','Weekend mood','New drop','Throwback','Work in progress','Street food run','Morning miles', NULL])[1 + floor(random() * 8)::int],
  (ARRAY['Mumbai','New York','Tokyo','Berlin','London','Bali','Lagos', NULL, NULL])[1 + floor(random() * 9)::int],
  timestamptz '2025-01-01' + random() * interval '690 days'
FROM generate_series(1, 12000) g;

INSERT INTO comments
SELECT g, p.id, 1 + floor(random() * 3000)::int,
  (ARRAY['Love this!','So good','Where is this?','Amazing shot','Need this','Haha true','Goals','Saved for later'])[1 + floor(random() * 8)::int],
  p.created_at + random() * interval '7 days'
FROM (SELECT g, 1 + floor(random() * 12000)::int AS post FROM generate_series(1, 22000) g) c
JOIN posts p ON p.id = c.post
ORDER BY g;

-- Squaring the random number makes some posts and accounts far more popular than others.
INSERT INTO likes
SELECT l.user_id, l.post_id, p.created_at + random() * interval '10 days'
FROM (
  SELECT DISTINCT 1 + floor(random() * 3000)::int AS user_id, 1 + floor(power(random(), 2) * 12000)::int AS post_id
  FROM generate_series(1, 62000)
) l
JOIN posts p ON p.id = l.post_id;

INSERT INTO follows
SELECT a, b, timestamptz '2025-01-01' + random() * interval '690 days'
FROM (
  SELECT DISTINCT 1 + floor(random() * 3000)::int AS a, 1 + floor(power(random(), 3) * 3000)::int AS b
  FROM generate_series(1, 26000)
) f
WHERE a <> b;

INSERT INTO hashtags
SELECT ordinality, name
FROM unnest(ARRAY['travel','food','fitness','art','photography','fashion','music','nature','coding','coffee',
  'sunset','dogs','cats','books','design','startup','running','cooking','gaming','diy']) WITH ORDINALITY AS t(name, ordinality);

INSERT INTO post_hashtags
SELECT DISTINCT 1 + floor(random() * 12000)::int, 1 + floor(power(random(), 2) * 20)::int
FROM generate_series(1, 18000);

CREATE INDEX ON posts (user_id);
CREATE INDEX ON comments (post_id);
CREATE INDEX ON likes (post_id);
ANALYZE users, posts, comments, likes, follows, hashtags, post_hashtags;
