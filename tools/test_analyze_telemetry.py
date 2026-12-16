"""Run: python3 -m unittest discover -s tools"""
import unittest

from analyze_telemetry import analyze

LOG = """EVT BOOT infra-monitor 1.0
EVT CONFIG TEMP_WARN 30.00
temp:24.0 hum:55.0 water:0 amps:0.50 fan:0 valve:0
EVT ALERT TEMP_HIGH WARNING 31.00
EVT ACT FAN ON TEMP_HIGH
temp:31.0 hum:55.0 water:0 amps:0.50 fan:1 valve:0
EVT FAULT DHT no-response
water:0 amps:0.50 fan:1 valve:0
EVT CLEAR TEMP_HIGH
EVT ALERT LEAK CRITICAL 60.0
""".splitlines()


class AnalyzeTest(unittest.TestCase):
    def test_raw_capture(self):
        r = analyze(LOG)
        self.assertEqual(r["frames"], 3)
        self.assertFalse(r["timestamped"])
        self.assertEqual(r["metrics"]["temp"]["count"], 2)
        self.assertAlmostEqual(r["metrics"]["temp"]["max"], 31.0)
        codes = {a["code"]: a for a in r["alerts"]}
        self.assertEqual(codes["TEMP_HIGH"]["cleared"] - codes["TEMP_HIGH"]["raised"], 2)  # two frames between ALERT and CLEAR
        self.assertIsNone(codes["LEAK"]["cleared"])
        self.assertEqual(r["actions"][0]["actuator"], "FAN")
        self.assertEqual(r["faults"][0]["sensor"], "DHT")

    def test_config_lines_are_not_telemetry(self):
        self.assertNotIn("TEMP_WARN", analyze(LOG)["metrics"])


if __name__ == "__main__":
    unittest.main()
