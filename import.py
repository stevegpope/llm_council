import os
from pathlib import Path
from dotenv import load_dotenv

# 1. Print current working directory
print("Current Working Directory:", os.getcwd())

# 2. Check if .env physically exists in this directory
env_path = Path(".env")
print(".env file exists here:", env_path.exists())

# 3. Explicitly try to load it and print result
success = load_dotenv(dotenv_path=env_path, override=True)
print("Was .env successfully loaded?:", success)

# 4. Check your target variable (replace with your actual key name)
print("Value of your variable:", os.environ.get("NVIDIA_API_KEY"))
