-- AlterTable: the lesson note as sections (schema version 2). NULL for every note written before this, which keep using `content`.
ALTER TABLE `lesson_notes` ADD COLUMN `structuredJson` LONGTEXT NULL;
