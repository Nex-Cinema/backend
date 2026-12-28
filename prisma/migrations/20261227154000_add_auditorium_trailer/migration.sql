-- A public video for WebGL projection is independent of the YouTube player.
ALTER TABLE `phim` ADD COLUMN `Trailer3D` TEXT NULL;

-- Repair only the original sample trailer with the mistyped video ID.
UPDATE `phim`
SET `Trailer` = 'https://www.youtube.com/watch?v=SEUXfv87Wpk'
WHERE `TenPhim` = 'Parasite' AND BINARY `Trailer` = 'https://www.youtube.com/watch?v=SEUXfv875pk';
