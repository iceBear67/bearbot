PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_message_log` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`direction` text NOT NULL,
	`kind` text NOT NULL,
	`thread_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`message_id` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	`quote_id` text,
	CONSTRAINT "message_log_direction" CHECK("__new_message_log"."direction" in ('in', 'out')),
	CONSTRAINT "message_log_kind" CHECK("__new_message_log"."kind" in ('message', 'command', 'reaction'))
);
--> statement-breakpoint
INSERT INTO `__new_message_log`("seq", "direction", "kind", "thread_id", "channel_id", "message_id", "payload", "created_at", "quote_id") SELECT "seq", "direction", "kind", "thread_id", "channel_id", "message_id", "payload", "created_at", "quote_id" FROM `message_log` WHERE `kind` <> 'action';--> statement-breakpoint
UPDATE `sqlite_sequence` SET `seq` = MAX(`seq`, COALESCE((SELECT `seq` FROM `sqlite_sequence` WHERE `name` = 'message_log'), 0)) WHERE `name` = '__new_message_log';--> statement-breakpoint
INSERT INTO `sqlite_sequence` (`name`, `seq`) SELECT '__new_message_log', `seq` FROM `sqlite_sequence` WHERE `name` = 'message_log' AND NOT EXISTS (SELECT 1 FROM `sqlite_sequence` WHERE `name` = '__new_message_log');--> statement-breakpoint
DROP TABLE `message_log`;--> statement-breakpoint
ALTER TABLE `__new_message_log` RENAME TO `message_log`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `message_log_created_at` ON `message_log` (`created_at`);--> statement-breakpoint
CREATE INDEX `message_log_channel` ON `message_log` (`channel_id`,`seq`);--> statement-breakpoint
CREATE INDEX `message_log_thread` ON `message_log` (`thread_id`,`seq`);--> statement-breakpoint
CREATE INDEX `message_log_message` ON `message_log` (`thread_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `message_log_quote` ON `message_log` (`thread_id`,`quote_id`);