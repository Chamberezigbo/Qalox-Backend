-- A school may now redeem a coupon again after its earlier free period has
-- elapsed, so "one redemption per school, ever" ends: the unique index on
-- schoolId becomes a plain index. The plain index is created before the
-- unique one is dropped because MySQL requires an index on the schoolId
-- foreign key at all times.
CREATE INDEX `coupon_redemptions_schoolId_idx` ON `coupon_redemptions`(`schoolId`);
DROP INDEX `coupon_redemptions_schoolId_key` ON `coupon_redemptions`;
