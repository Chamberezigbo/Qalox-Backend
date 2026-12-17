-- Tracks when the admin last shared a parent's credentials, per channel.
ALTER TABLE `parents`
    ADD COLUMN `smsSentAt` DATETIME(3) NULL,
    ADD COLUMN `whatsappSentAt` DATETIME(3) NULL,
    ADD COLUMN `credsCopiedAt` DATETIME(3) NULL;
