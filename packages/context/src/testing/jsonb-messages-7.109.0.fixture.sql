-- The schema of the Postgres context store in release 7.109.0, the last one
-- that kept message data as jsonb, dumped by pg_dump --schema=zukhruf --inserts: all 17
-- statements of its declaration (git show release/7.109.0:packages/context/src/lib/store/ddl.postgres.ts),
-- applied by @zukhruf/schema-drift 0.8.823, which wrote the ledger. Then plain INSERTs made one chat
-- with one message, and a branch, a checkpoint and a search row that point at that message.
--
-- PostgreSQL database dump
--


-- Dumped from database version 18.7
-- Dumped by pg_dump version 18.7

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: zukhruf; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA zukhruf;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: branches; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.branches (
    id text NOT NULL,
    chatid text NOT NULL,
    name text NOT NULL,
    headmessageid text,
    isactive boolean DEFAULT false NOT NULL,
    createdat bigint NOT NULL
);


--
-- Name: chats; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.chats (
    id text NOT NULL,
    userid text NOT NULL,
    title text,
    metadata jsonb,
    createdat bigint DEFAULT ((EXTRACT(epoch FROM now()) * (1000)::numeric))::bigint NOT NULL,
    updatedat bigint DEFAULT ((EXTRACT(epoch FROM now()) * (1000)::numeric))::bigint NOT NULL
);


--
-- Name: checkpoints; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.checkpoints (
    id text NOT NULL,
    chatid text NOT NULL,
    name text NOT NULL,
    messageid text NOT NULL,
    createdat bigint NOT NULL
);


--
-- Name: messages; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.messages (
    id text NOT NULL,
    chatid text NOT NULL,
    parentid text,
    name text NOT NULL,
    type text,
    data jsonb NOT NULL,
    createdat bigint NOT NULL
);


--
-- Name: messages_fts; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.messages_fts (
    messageid text NOT NULL,
    chatid text NOT NULL,
    name text NOT NULL,
    content text NOT NULL,
    content_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, content)) STORED
);


--
-- Name: zukhruf_schema_drift; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_schema_drift (
    name text NOT NULL,
    kind text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    owner text
);


--
-- Data for Name: branches; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.branches VALUES ('branch-jsonb', 'chat-jsonb', 'main', 'msg-jsonb', true, 1);


--
-- Data for Name: chats; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.chats VALUES ('chat-jsonb', 'user-1', NULL, NULL, 1, 1);


--
-- Data for Name: checkpoints; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.checkpoints VALUES ('checkpoint-jsonb', 'chat-jsonb', 'start', 'msg-jsonb', 1);


--
-- Data for Name: messages; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.messages VALUES ('msg-jsonb', 'chat-jsonb', NULL, 'user', 'message', '{"text": "kept"}', 1);


--
-- Data for Name: messages_fts; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.messages_fts VALUES ('msg-jsonb', 'chat-jsonb', 'user', '{"text":"kept"}', DEFAULT);


--
-- Data for Name: zukhruf_schema_drift; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf', 'schema', 'eb4136f8b6fa98b6965336f15d68bb61b9465f8d8a0e67a0772025115939cd14', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.chats', 'table', '862662f01ec07ae12c9d2b7e9af14b7b6a142ab3128b0cfc482616d0a8f62a48', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_updatedAt', 'index', 'ff82f7effd277b610bc124f66bd6e5d616efd466697b053080aefb616288a73c', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_userId', 'index', 'c8b139d98601ba7abef5a7a2b9ee80acf5dcc76a228dd775c11d53ff07929509', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_metadata', 'index', 'a6c22c3c9ad4311df7cf3c59317e638751ee44b86524a8bdffb93ee50c841066', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.messages', 'table', '9c3dee9772be6f657ab2f262cfb771a926002ef5ecdb7c0d50e54e4b4851515c', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_chatId', 'index', '0e303a4891fa4c2454f8bc058225a6deaf001eb8655a292ed0e7e2fdc5d73f1e', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_parentId', 'index', '92a71e03a4d17fc1873f0aeff182ef53b79e9e04b3ea82f51969e0cfc95b3645', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.branches', 'table', '4768db404ead9171c96939e592ce2c6102d0e532e6191e7803d9be8e40a00eb5', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_branches_chatId', 'index', 'c52d3c1f3f8e74d236221637e5c9d118dddbf0536f9f6d12acb08991346d41b9', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_branches_headMessageId', 'index', '5a03df2e2dc118448d7f5e81338d100f92434d715a9ccf0d91bfedf0b0721fd7', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.checkpoints', 'table', 'ad910e7ddb9576dcbe6806a918665f99c2fa2e43af72385ec532af29019ea8f5', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_checkpoints_chatId', 'index', 'dbc88eee9adf617bda33c0f8b1997a199ef0dfa81468155f523fee570cecff49', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_checkpoints_messageId', 'index', '32272e4cff104072787044f6679f5d1554cc92a4a96c54195b263453e959a145', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.messages_fts', 'table', 'cae12c40782e8d3e3d43b278641df66a299e204d0e060c0e37346e97049c9340', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_fts_vector', 'index', '9dcdbf2d62573a6cf956b1886219c244f180cd373cedd05e7c366cfa4285035c', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_fts_chatId', 'index', 'a086e9b9596a03cd123e76d406a656c0de628a5f6eb825419cadad12eefa0cac', '2026-12-27 00:35:01.014966+00', '@deepagents/context/store');


--
-- Name: branches branches_chatid_name_key; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.branches
    ADD CONSTRAINT branches_chatid_name_key UNIQUE (chatid, name);


--
-- Name: branches branches_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.branches
    ADD CONSTRAINT branches_pkey PRIMARY KEY (id);


--
-- Name: chats chats_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.chats
    ADD CONSTRAINT chats_pkey PRIMARY KEY (id);


--
-- Name: checkpoints checkpoints_chatid_name_key; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.checkpoints
    ADD CONSTRAINT checkpoints_chatid_name_key UNIQUE (chatid, name);


--
-- Name: checkpoints checkpoints_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.checkpoints
    ADD CONSTRAINT checkpoints_pkey PRIMARY KEY (id);


--
-- Name: messages_fts messages_fts_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.messages_fts
    ADD CONSTRAINT messages_fts_pkey PRIMARY KEY (messageid);


--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);


--
-- Name: zukhruf_schema_drift zukhruf_schema_drift_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_schema_drift
    ADD CONSTRAINT zukhruf_schema_drift_pkey PRIMARY KEY (kind, name);


--
-- Name: idx_branches_chatId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_branches_chatId" ON zukhruf.branches USING btree (chatid);


--
-- Name: idx_branches_headMessageId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_branches_headMessageId" ON zukhruf.branches USING btree (headmessageid);


--
-- Name: idx_chats_metadata; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX idx_chats_metadata ON zukhruf.chats USING gin (metadata);


--
-- Name: idx_chats_updatedAt; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_chats_updatedAt" ON zukhruf.chats USING btree (updatedat);


--
-- Name: idx_chats_userId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_chats_userId" ON zukhruf.chats USING btree (userid);


--
-- Name: idx_checkpoints_chatId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_checkpoints_chatId" ON zukhruf.checkpoints USING btree (chatid);


--
-- Name: idx_checkpoints_messageId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_checkpoints_messageId" ON zukhruf.checkpoints USING btree (messageid);


--
-- Name: idx_messages_chatId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_messages_chatId" ON zukhruf.messages USING btree (chatid);


--
-- Name: idx_messages_fts_chatId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_messages_fts_chatId" ON zukhruf.messages_fts USING btree (chatid);


--
-- Name: idx_messages_fts_vector; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX idx_messages_fts_vector ON zukhruf.messages_fts USING gin (content_vector);


--
-- Name: idx_messages_parentId; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX "idx_messages_parentId" ON zukhruf.messages USING btree (parentid);


--
-- Name: branches branches_chatid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.branches
    ADD CONSTRAINT branches_chatid_fkey FOREIGN KEY (chatid) REFERENCES zukhruf.chats(id) ON DELETE CASCADE;


--
-- Name: branches branches_headmessageid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.branches
    ADD CONSTRAINT branches_headmessageid_fkey FOREIGN KEY (headmessageid) REFERENCES zukhruf.messages(id);


--
-- Name: checkpoints checkpoints_chatid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.checkpoints
    ADD CONSTRAINT checkpoints_chatid_fkey FOREIGN KEY (chatid) REFERENCES zukhruf.chats(id) ON DELETE CASCADE;


--
-- Name: checkpoints checkpoints_messageid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.checkpoints
    ADD CONSTRAINT checkpoints_messageid_fkey FOREIGN KEY (messageid) REFERENCES zukhruf.messages(id);


--
-- Name: messages messages_chatid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.messages
    ADD CONSTRAINT messages_chatid_fkey FOREIGN KEY (chatid) REFERENCES zukhruf.chats(id) ON DELETE CASCADE;


--
-- Name: messages_fts messages_fts_messageid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.messages_fts
    ADD CONSTRAINT messages_fts_messageid_fkey FOREIGN KEY (messageid) REFERENCES zukhruf.messages(id) ON DELETE CASCADE;


--
-- Name: messages messages_parentid_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.messages
    ADD CONSTRAINT messages_parentid_fkey FOREIGN KEY (parentid) REFERENCES zukhruf.messages(id);


--
-- PostgreSQL database dump complete
--
