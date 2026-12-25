"""Parsers of the read-only hardware discovery commands, on output captured from a
Baseband 5216 running RadioNode 20.Q4 (MAC addresses and serial numbers replaced).

Run inside the app image:
  docker run --rm -e DATA_DIR=/tmp/d -v $PWD/backend:/w -w /w bbu-manager:latest python -m unittest discover -s tests -v
"""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("DATA_DIR", "/tmp/eem-test-data")

from app.hardware import parse_gpsstatus, parse_lhlist, parse_show_port_details  # noqa: E402

FX = Path(__file__).resolve().parent / "fixtures"


def fx(name: str) -> str:
    return (FX / name).read_text()


class ShowPortDetails(unittest.TestCase):
    def setUp(self):
        self.ports = {p["name"]: p for p in parse_show_port_details(fx("ecli_show_port_details_20q4.txt"))}

    def test_all_tn_connectors(self):
        self.assertEqual(sorted(self.ports), ["TN_A", "TN_B", "TN_C"])

    def test_tn_a_rj45_disabled(self):
        a = self.ports["TN_A"]
        self.assertEqual(a["type"], "RJ45")
        self.assertFalse(a["enabled"])
        self.assertEqual(a["link"], "DOWN")
        self.assertFalse(a["sfp"]["present"])
        self.assertEqual(a["capabilities"]["fixed"], ["100M FULL", "1G FULL"])
        self.assertEqual(a["capabilities"]["masterSlave"], ["AUTO", "MASTER", "SLAVE"])
        self.assertEqual(a["config"]["speed"], "1G FULL")
        self.assertIsNone(a["state"]["speed"])
        self.assertIsNone(a["user"])
        self.assertEqual(a["mac"], "02:00:00:00:00:01")

    def test_tn_b_empty_sfp_cage(self):
        b = self.ports["TN_B"]
        self.assertEqual(b["type"], "SFP")
        self.assertFalse(b["sfp"]["present"])
        self.assertIsNone(b["sfp"]["info"])
        self.assertEqual(b["capabilities"]["fixed"], ["1G FULL", "10G FULL"])
        self.assertEqual(b["capabilities"]["masterSlave"], [])

    def test_tn_c_sfp_and_diagnostics(self):
        c = self.ports["TN_C"]
        self.assertTrue(c["enabled"])
        self.assertEqual(c["link"], "UP")
        self.assertEqual(c["state"]["speed"], "1G FULL")
        self.assertEqual(c["user"], {"autoneg": True, "speed": "1G FULL", "masterSlave": "AUTO"})
        info = c["sfp"]["info"]
        self.assertTrue(c["sfp"]["present"])
        self.assertEqual(info["vendor"], "UBIQUITI")
        self.assertEqual(info["pn"], "SFP-GE-LXD")
        self.assertEqual(info["compliance"], ["1000BASE_LX"])
        self.assertEqual(info["speed"], "1000Mb/s")
        self.assertFalse(info["ericsson"])
        d = c["sfp"]["diagnostics"]
        self.assertEqual(sorted(d), ["rxpower", "rxpowerdbm", "temperature", "txbias", "txpower", "txpowerdbm", "vcc"])
        self.assertAlmostEqual(d["temperature"]["current"], 43.496)
        self.assertAlmostEqual(d["rxpowerdbm"]["current"], -2.248)
        self.assertAlmostEqual(d["txpowerdbm"]["alarmLow"], -13.468)
        self.assertEqual(d["vcc"]["unit"], "V")

    def test_tolerates_noise_and_missing_fields(self):
        txt = "show port details\nPort  : TN_X\n  Link state : up\n(Transport=1)>"
        p = parse_show_port_details(txt)
        self.assertEqual(len(p), 1)
        self.assertEqual(p[0]["link"], "UP")
        self.assertIsNone(p[0]["type"])
        self.assertFalse(p[0]["sfp"]["present"])
        self.assertEqual(parse_show_port_details("ERROR: Unknown identifier: 'port'\n(Transport=1)>"), [])


class Lhlist(unittest.TestCase):
    def test_ldn_columns(self):
        rows = parse_lhlist(fx("coli_lhlist_ldn_20q4.txt"))
        self.assertEqual(len(rows), 3)
        by = {r["hwType"]: r for r in rows}
        self.assertEqual(by["IRU 2242"]["linkHandler"], "BXP_2049")
        self.assertEqual(by["IRU 2242"]["ldn"], "ManagedElement=1,Equipment=1,FieldReplaceableUnit=IRU-S2")
        self.assertEqual(by["Radio 2208 B48"]["productNumber"], "KRC 161 711/1")
        self.assertIsNone(by["Baseband 5216"]["linkHandler"])
        self.assertEqual(by["Baseband 5216"]["ldn"], "ManagedElement=1,Equipment=1,FieldReplaceableUnit=1")

    def test_without_ldn_column(self):
        txt = ("=====\nLINKHANDLER          HWTYPE                  PRODUCT ID             REV          SERIAL              PRODUCTION DATE\n"
               "=====\nBXP_2048             Radio 2208 B48          KRC 161 711/1          R1A          XXXXXXXXXX          20180110\n")
        rows = parse_lhlist(txt)
        self.assertEqual(rows[0]["linkHandler"], "BXP_2048")
        self.assertIsNone(rows[0]["ldn"])
        self.assertEqual(parse_lhlist("no such command"), [])


class GpsStatus(unittest.TestCase):
    def test_receiver(self):
        g = parse_gpsstatus(fx("coli_gpsstatus_20q4.txt"))
        self.assertEqual(g["product"], "GPS 03 01")
        self.assertEqual(g["productNumber"], "NCD 901 56/1")
        self.assertEqual(g["antenna"], "Normal")
        self.assertEqual(g["state"], "Operational with 1PPS and Time message")
        self.assertNotIn("latitude", " ".join(map(str, g.values())).lower())

    def test_no_gps(self):
        self.assertIsNone(parse_gpsstatus(""))


if __name__ == "__main__":
    unittest.main()
