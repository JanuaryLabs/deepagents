-- The schema that PostgresAgentStorage.install of @deepagents/agent@7.122.3 made in a
-- database, dumped by pg_dump --schema=zukhruf --inserts: one chat with two messages,
-- which its PostgresContextStore wrote, and one finished stream with its chunk.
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


--
-- Name: notify_stream_chunks_insert(); Type: FUNCTION; Schema: zukhruf; Owner: -
--

CREATE FUNCTION zukhruf.notify_stream_chunks_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  changed_stream_id TEXT;
BEGIN
  FOR changed_stream_id IN
    SELECT DISTINCT stream_id FROM new_rows
  LOOP
    PERFORM pg_notify(
      'deepagents_stream_changes',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', changed_stream_id,
        'kind', 'chunks'
      )::text
    );
  END LOOP;
  RETURN NULL;
END;
$$;


--
-- Name: notify_stream_status_update(); Type: FUNCTION; Schema: zukhruf; Owner: -
--

CREATE FUNCTION zukhruf.notify_stream_status_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_notify(
      'deepagents_stream_changes',
      json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'streamId', NEW.id,
        'kind', 'status'
      )::text
    );
  END IF;
  RETURN NEW;
END;
$$;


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
    data json NOT NULL,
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
-- Name: stream_chunks; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.stream_chunks (
    stream_id text NOT NULL,
    seq integer NOT NULL,
    data jsonb NOT NULL,
    created_at bigint NOT NULL
);


--
-- Name: streams; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.streams (
    id text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    created_at bigint NOT NULL,
    started_at bigint,
    finished_at bigint,
    cancel_requested_at bigint,
    error text,
    CONSTRAINT streams_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);


--
-- Name: zukhruf_admitted_messages; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_admitted_messages (
    turn_id text NOT NULL,
    chat_id text NOT NULL,
    digest text NOT NULL
);


--
-- Name: zukhruf_deleted_conversations; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_deleted_conversations (
    chat_id text NOT NULL,
    deleted_at bigint NOT NULL
);


--
-- Name: zukhruf_mailbox_activity; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_mailbox_activity (
    recipient_chat_id text NOT NULL,
    recipient_user_id text NOT NULL,
    turn_id text NOT NULL
);


--
-- Name: zukhruf_mailbox_consumed_terminal_ids; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_mailbox_consumed_terminal_ids (
    communication_id text NOT NULL
);


--
-- Name: zukhruf_mailbox_items; Type: TABLE; Schema: zukhruf; Owner: -
--

CREATE TABLE zukhruf.zukhruf_mailbox_items (
    sequence bigint NOT NULL,
    communication_id text NOT NULL,
    recipient_chat_id text NOT NULL,
    recipient_user_id text NOT NULL,
    communication jsonb NOT NULL
);


--
-- Name: zukhruf_mailbox_items_sequence_seq; Type: SEQUENCE; Schema: zukhruf; Owner: -
--

ALTER TABLE zukhruf.zukhruf_mailbox_items ALTER COLUMN sequence ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME zukhruf.zukhruf_mailbox_items_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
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

INSERT INTO zukhruf.branches VALUES ('1683dfa6-c2f0-4bdb-aa46-97e5a3ade164', 'old-chat', 'main', 'old-2', true, 1798327944913);


--
-- Data for Name: chats; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.chats VALUES ('old-chat', 'user-1', 'Ferry', '{"pinned": true}', 1798327944910, 1798327944910);


--
-- Data for Name: checkpoints; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: messages; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.messages VALUES ('old-1', 'old-chat', NULL, 'user', NULL, '"which harbour"', 1767225600000);
INSERT INTO zukhruf.messages VALUES ('old-2', 'old-chat', 'old-1', 'assistant', NULL, '{"text":"the northern one"}', 1767225601000);


--
-- Data for Name: messages_fts; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.messages_fts VALUES ('old-1', 'old-chat', 'user', 'which harbour', DEFAULT);
INSERT INTO zukhruf.messages_fts VALUES ('old-2', 'old-chat', 'assistant', '{"text":"the northern one"}', DEFAULT);


--
-- Data for Name: stream_chunks; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.stream_chunks VALUES ('old-stream', 0, '{"id": "t", "type": "text-delta", "delta": "hi"}', 1767225600500);


--
-- Data for Name: streams; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.streams VALUES ('old-stream', 'completed', 1767225600000, 1767225600000, 1767225601000, NULL, NULL);


--
-- Data for Name: zukhruf_admitted_messages; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: zukhruf_deleted_conversations; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: zukhruf_mailbox_activity; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: zukhruf_mailbox_consumed_terminal_ids; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: zukhruf_mailbox_items; Type: TABLE DATA; Schema: zukhruf; Owner: -
--



--
-- Data for Name: zukhruf_schema_drift; Type: TABLE DATA; Schema: zukhruf; Owner: -
--

INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf', 'schema', 'eb4136f8b6fa98b6965336f15d68bb61b9465f8d8a0e67a0772025115939cd14', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.chats', 'table', '862662f01ec07ae12c9d2b7e9af14b7b6a142ab3128b0cfc482616d0a8f62a48', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_updatedAt', 'index', 'ff82f7effd277b610bc124f66bd6e5d616efd466697b053080aefb616288a73c', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_userId', 'index', 'c8b139d98601ba7abef5a7a2b9ee80acf5dcc76a228dd775c11d53ff07929509', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_chats_metadata', 'index', 'a6c22c3c9ad4311df7cf3c59317e638751ee44b86524a8bdffb93ee50c841066', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.messages', 'table', '55a58646f7a99aa2d2b2351b6a4a5fc2df0cede7bf3fac329d95e79e037db7fa', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_chatId', 'index', '0e303a4891fa4c2454f8bc058225a6deaf001eb8655a292ed0e7e2fdc5d73f1e', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_parentId', 'index', '92a71e03a4d17fc1873f0aeff182ef53b79e9e04b3ea82f51969e0cfc95b3645', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.branches', 'table', '4768db404ead9171c96939e592ce2c6102d0e532e6191e7803d9be8e40a00eb5', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_branches_chatId', 'index', 'c52d3c1f3f8e74d236221637e5c9d118dddbf0536f9f6d12acb08991346d41b9', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_branches_headMessageId', 'index', '5a03df2e2dc118448d7f5e81338d100f92434d715a9ccf0d91bfedf0b0721fd7', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.checkpoints', 'table', 'ad910e7ddb9576dcbe6806a918665f99c2fa2e43af72385ec532af29019ea8f5', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_checkpoints_chatId', 'index', 'dbc88eee9adf617bda33c0f8b1997a199ef0dfa81468155f523fee570cecff49', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_checkpoints_messageId', 'index', '32272e4cff104072787044f6679f5d1554cc92a4a96c54195b263453e959a145', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.messages_fts', 'table', 'cae12c40782e8d3e3d43b278641df66a299e204d0e060c0e37346e97049c9340', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_fts_vector', 'index', '9dcdbf2d62573a6cf956b1886219c244f180cd373cedd05e7c366cfa4285035c', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_messages_fts_chatId', 'index', 'a086e9b9596a03cd123e76d406a656c0de628a5f6eb825419cadad12eefa0cac', '2026-12-26 23:32:24.789765+00', '@deepagents/context/store');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.streams', 'table', 'c6b8ef67993c386c8a97b99defecd8633a6b05661976f4d67685ceee1bb12096', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.stream_chunks', 'table', '70b797e6ce846d93dc07bec189570e7c569c3c8a0a2e156f1edb0960d39dbeb1', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_streams_created_at_id', 'index', '5e1950e15f2a7278cb932d93417d36b31e7f74b2d179146dea6772c9137004f2', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.idx_streams_status_created_at_id', 'index', 'b6fb0acd0b607ecbbd38dba5b5e881c807bee7f7838799f452e87c42246183f1', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.notify_stream_chunks_insert', 'function', '5eb7e10bebffe42e94033ff7f6595b12d014c66d68275cc003738cda8ccd08f2', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.stream_chunks.stream_chunks_notify_insert', 'trigger', '8b2486cd33cc0bc89ba5c8d009f8a8d6e95facd00864a8a81ca7725eb2152f01', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.notify_stream_status_update', 'function', 'ea178e85572779342bcc1a2578430ad4363a365970804a44a2c774ec4cf09655', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.streams.streams_notify_status_update', 'trigger', '2151114cd0d7b5fe80f1c54a465d3ce6d0c39fea6cc937f0494e0450bd450765', '2026-12-26 23:32:24.83932+00', '@deepagents/context/stream');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_mailbox_items', 'table', 'c9baf60570cfb905c97650615336b61d31db0818e561c7a9bf1855b997d3d278', '2026-12-26 23:32:24.85967+00', '@deepagents/agent/mailbox');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_mailbox_recipient_sequence', 'index', '711fdd21a86ee6418b727ff616755efa5f34935004281dc9f355ba7028c9d6bb', '2026-12-26 23:32:24.85967+00', '@deepagents/agent/mailbox');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_mailbox_activity', 'table', '51df2e5ec99b583bf1ffab6b073c1eb544ff8e8ddebb45cc61b7d8378599342f', '2026-12-26 23:32:24.85967+00', '@deepagents/agent/mailbox');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_mailbox_consumed_terminal_ids', 'table', 'ad01a69cc9b73e4f8a1ef4a8518235ca6e949502e2bfaaedd597b5bc7b875708', '2026-12-26 23:32:24.85967+00', '@deepagents/agent/mailbox');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_deleted_conversations', 'table', '2a0067e011f350953fcc46f2f83c9397c77ba932529839f915231ad74265eb04', '2026-12-26 23:32:24.876659+00', '@deepagents/agent/deleted-conversations');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_admitted_messages', 'table', 'ce79659a1b6b3cf7f4ae42a2809487e4f42827a361435db3a38179124be2814c', '2026-12-26 23:32:24.889203+00', '@deepagents/agent/admitted-messages');
INSERT INTO zukhruf.zukhruf_schema_drift VALUES ('zukhruf.zukhruf_admitted_messages_chat', 'index', '902d888e0acaaa5a2a27e1664c5f0bfe2a8c115fe179e2cdb0c9afd2f185b1bf', '2026-12-26 23:32:24.889203+00', '@deepagents/agent/admitted-messages');


--
-- Name: zukhruf_mailbox_items_sequence_seq; Type: SEQUENCE SET; Schema: zukhruf; Owner: -
--

SELECT pg_catalog.setval('zukhruf.zukhruf_mailbox_items_sequence_seq', 1, false);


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
-- Name: stream_chunks stream_chunks_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.stream_chunks
    ADD CONSTRAINT stream_chunks_pkey PRIMARY KEY (stream_id, seq);


--
-- Name: streams streams_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.streams
    ADD CONSTRAINT streams_pkey PRIMARY KEY (id);


--
-- Name: zukhruf_admitted_messages zukhruf_admitted_messages_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_admitted_messages
    ADD CONSTRAINT zukhruf_admitted_messages_pkey PRIMARY KEY (turn_id);


--
-- Name: zukhruf_deleted_conversations zukhruf_deleted_conversations_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_deleted_conversations
    ADD CONSTRAINT zukhruf_deleted_conversations_pkey PRIMARY KEY (chat_id);


--
-- Name: zukhruf_mailbox_activity zukhruf_mailbox_activity_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_mailbox_activity
    ADD CONSTRAINT zukhruf_mailbox_activity_pkey PRIMARY KEY (recipient_chat_id, recipient_user_id);


--
-- Name: zukhruf_mailbox_consumed_terminal_ids zukhruf_mailbox_consumed_terminal_ids_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_mailbox_consumed_terminal_ids
    ADD CONSTRAINT zukhruf_mailbox_consumed_terminal_ids_pkey PRIMARY KEY (communication_id);


--
-- Name: zukhruf_mailbox_items zukhruf_mailbox_items_communication_id_key; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_mailbox_items
    ADD CONSTRAINT zukhruf_mailbox_items_communication_id_key UNIQUE (communication_id);


--
-- Name: zukhruf_mailbox_items zukhruf_mailbox_items_pkey; Type: CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.zukhruf_mailbox_items
    ADD CONSTRAINT zukhruf_mailbox_items_pkey PRIMARY KEY (sequence);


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
-- Name: idx_streams_created_at_id; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX idx_streams_created_at_id ON zukhruf.streams USING btree (created_at, id);


--
-- Name: idx_streams_status_created_at_id; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX idx_streams_status_created_at_id ON zukhruf.streams USING btree (status, created_at, id);


--
-- Name: zukhruf_admitted_messages_chat; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX zukhruf_admitted_messages_chat ON zukhruf.zukhruf_admitted_messages USING btree (chat_id);


--
-- Name: zukhruf_mailbox_recipient_sequence; Type: INDEX; Schema: zukhruf; Owner: -
--

CREATE INDEX zukhruf_mailbox_recipient_sequence ON zukhruf.zukhruf_mailbox_items USING btree (recipient_chat_id, recipient_user_id, sequence);


--
-- Name: stream_chunks stream_chunks_notify_insert; Type: TRIGGER; Schema: zukhruf; Owner: -
--

CREATE TRIGGER stream_chunks_notify_insert AFTER INSERT ON zukhruf.stream_chunks REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION zukhruf.notify_stream_chunks_insert();


--
-- Name: streams streams_notify_status_update; Type: TRIGGER; Schema: zukhruf; Owner: -
--

CREATE TRIGGER streams_notify_status_update AFTER UPDATE OF status ON zukhruf.streams FOR EACH ROW EXECUTE FUNCTION zukhruf.notify_stream_status_update();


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
-- Name: stream_chunks stream_chunks_stream_id_fkey; Type: FK CONSTRAINT; Schema: zukhruf; Owner: -
--

ALTER TABLE ONLY zukhruf.stream_chunks
    ADD CONSTRAINT stream_chunks_stream_id_fkey FOREIGN KEY (stream_id) REFERENCES zukhruf.streams(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


