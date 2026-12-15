import { expect, test } from "bun:test";
import { file } from "bun";
import { Client } from "pg";
import { ensureDatabaseExists, getTestDatabaseUrl } from "./db";

const migration = (name: string) =>
  file(
    new URL(`../../../db/src/migrations/${name}/migration.sql`, import.meta.url)
  ).text();

test("Probe G: populated upgrade merges equal ISRCs, preserving sources, anchors, nulls and the best playback slots", async () => {
  const connectionString = getTestDatabaseUrl();
  await ensureDatabaseExists(new URL(connectionString));
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    const schema = `upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
    await client.query(
      `CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}`
    );
    await client.query(await migration("20261214204743_init_domain"));
    await client.query(await migration("20261214232925_auth_rate_limit"));
    await client.query(`
      INSERT INTO track (id,isrc,title,artist,duration_ms,source_provider,source_id) VALUES
        ('A','USABC1234567','Song','Aya',123000,'spotify','sp1'),
        ('B','USABC1234567','Song','Aya',124000,'apple_music','apple1'),
        ('C',NULL,'Song','Aya',125000,'youtube_music','video1'),
        ('D',NULL,'Song','Aya',126000,'spotify','sp2'),
        ('E','USABC1234567','Song','Aya',127000,'spotify','sp3'),
        ('F','USABC1234568','Song','Aya',128000,'apple_music','apple2');
      INSERT INTO jam (id,name,invite_code) VALUES ('one','Mix','ABC'),('two','Other','DEF');
      INSERT INTO queue_item (id,jam_id,track_id,position,state,canonical_duration_ms) VALUES
        ('current','one','A',0,'current',123000),
        ('next','one','B',1,'upcoming',124000),
        ('old','two','C',0,'removed',125000),
        ('past','two','E',1,'played',127000);
      INSERT INTO jam_playback (jam_id,current_queue_item_id,anchor_position_ms,queue_version,epoch)
        VALUES ('one','current',3000,12,'epoch');
      INSERT INTO track_provider_match
        (id,track_id,provider,storefront,provider_track_id,status,method) VALUES
        ('sp','A','spotify','','sp1','matched','source'),
        ('miss','A','apple_music','fr',NULL,'unavailable','search'),
        ('fr','B','apple_music','fr','apple1','matched','source'),
        ('fr-guess','E','apple_music','fr','other','matched','search'),
        ('us','E','apple_music','us','us1','matched','isrc'),
        ('sp-guess','B','spotify','','sp3','matched','search');
    `);
    const anchor = (await client.query("SELECT * FROM jam_playback")).rows;
    await client.query(await migration("20261215141440_track_source"));
    const rows = async (text: string) =>
      (await client.query({ text, rowMode: "array" })).rows;
    expect(await rows("SELECT id,isrc FROM track ORDER BY id")).toEqual([
      ["A", "USABC1234567"],
      ["C", null],
      ["D", null],
      ["F", "USABC1234568"],
    ]);
    expect(
      await rows(
        "SELECT id,track_id,provider_track_id,storefront FROM track_source ORDER BY id"
      )
    ).toEqual([
      ["A", "A", "sp1", ""],
      ["B", "A", "apple1", "fr"],
      ["C", "C", "video1", ""],
      ["D", "D", "sp2", ""],
      ["E", "A", "sp3", ""],
      ["F", "F", "apple2", ""],
    ]);
    expect(
      await rows("SELECT id,track_id FROM track_provider_match ORDER BY id")
    ).toEqual([
      ["fr", "A"],
      ["sp", "A"],
      ["us", "A"],
    ]);
    const occurrences =
      "SELECT id,track_id,track_source_id,state,canonical_duration_ms FROM queue_item ORDER BY id";
    expect(await rows(occurrences)).toEqual([
      ["current", "A", "A", "current", 123_000],
      ["next", "A", "B", "upcoming", 124_000],
      ["old", "C", "C", "removed", 125_000],
      ["past", "A", "E", "played", 127_000],
    ]);
    await client.query("UPDATE track_source SET track_id='F' WHERE id='B'");
    expect(
      await rows("SELECT id,track_id FROM queue_item ORDER BY id")
    ).toEqual([
      ["current", "A"],
      ["next", "F"],
      ["old", "C"],
      ["past", "A"],
    ]);
    expect((await client.query("SELECT * FROM jam_playback")).rows).toEqual(
      anchor
    );
    await expect(
      client.query("UPDATE track SET isrc='USABC1234567' WHERE id='C'")
    ).rejects.toMatchObject({ code: "23505" });
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});
